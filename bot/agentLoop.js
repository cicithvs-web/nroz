/**
 * bot/agentLoop.js — Loop tool-calling AI (maraton sampai MAX_TOOL_ROUNDS langkah)
 * dengan dukungan Native `sendRichMessageDraft` (streaming mulus + `<tg-thinking>` + tombol Stop)
 * serta finalisasi `sendRichMessage` (Chat Pribadi & Grup).
 */

const { getAllToolDefinitions, executeTool, describeToolCall } = require("../agentTools.js");
const { saveMemory } = require("../dbHelper.js");
const {
  appendRawLog,
  saveTurnCheckpoint,
  clearTurnCheckpoint,
  saveTurnTrace,
  invalidateMemorySnapshot
} = require("../workspaceMemoryManager.js");
const ctx = require("./context");
const {
  getClient,
  getConfig,
  getModelChain,
  getClientForModel,
  formatModelLabel,
  resolveModelTarget,
  createChatCompletionWithRetry,
  recordModelSuccess,
  recordModelFailure
} = require("./config");
const { cleanFileTags, buildRichDraftMarkdown } = require("./text");
const { sendRichLongMessage, getSendOptions, replyText, replyRich, richMarkdownToLegacyFallback, sendRichDraft, stopTyping } = require("./send");
const { handleGeneratedFiles } = require("./fileDelivery");
const { triggerBackgroundCompaction } = require("./compaction");
const { maybeCompressMidTurnMessages, estimateMessagesChars } = require("./midTurnCompressor");
const { createContextTracker } = require("./contextBudget");
const { serializeTurnTranscript } = require("./turnTranscript");
const { createDoomLoopTracker } = require("../lib/doomLoopGuard");
const { redactSecrets } = require("../lib/secretRedactor");
const {
  pruneToolOutputsSlidingWindow,
  pruneToolOutputsBatchCacheSafe
} = require("../lib/toolOutputPruner");
const { formatTodoDetailsForTelegram } = require("../tools/todo");
const { pendingAskCount } = require("../tools/ask");
const { ingestChatMessage } = require("./knowledge");
const { isDraftStreaming } = require("./terminalStream");
const { activateSessionToolsFromUserText } = require("./prompt");
const { createTurnProgressMonitor } = require("./progressMonitor");

// Sesi AI yang sedang berjalan (untuk /stop & tombol Stop native): sessionId -> { cancelled, abort }
const activeTurnSessions = new Map();

// Interval update sendRichMessageDraft (~320ms = ~3 fps, jauh di bawah batas rate limit 20/5s & 40/30s)
const RICH_DRAFT_INTERVAL_MS = Number(process.env.RICH_DRAFT_MS) || 320;
const SHOW_THINKING_ON = (process.env.RICH_SHOW_THINKING || "on").toLowerCase() !== "off";
const SHOW_STEPS_ON = (process.env.RICH_SHOW_STEPS || "on").toLowerCase() !== "off";

/** Tool baca/query independen yang aman dijalankan serentak (Promise.all) dalam satu langkah. */
const PARALLEL_SAFE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "lsp",
  "job_list",
  "file_read",
  "file_list",
  "code_search",
  "code_intel",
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
  "list_tasks",
  "react_message"
]);

const MAX_STEERING_QUEUE = 10;
const STREAM_IDLE_TIMEOUT_MS = Number(process.env.STREAM_IDLE_TIMEOUT_MS) || 45_000;

/** Memutus SSE stream yang menggantung diam tanpa chunk agar segera failover ke model cadangan. */
async function* withStreamIdleWatchdog(stream, { idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS, abortController = null } = {}) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return;
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    yield* stream;
    return;
  }
  const iterator = stream[Symbol.asyncIterator]();
  while (true) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Stream menggantung tanpa chunk selama ${Math.round(idleTimeoutMs / 1000)}s`);
        err.code = "STREAM_STALL";
        err.isTransient = true;
        if (abortController && typeof abortController.abort === "function") {
          try { abortController.abort(err); } catch (_) {}
        }
        reject(err);
      }, idleTimeoutMs);
    });
    let nextRes;
    try {
      nextRes = await Promise.race([iterator.next(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (nextRes.done) break;
    yield nextRes.value;
  }
}

function parseToolArgsStrict(fnName, rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") return { ok: true, args: {} };
  if (typeof rawArgs === "object") return { ok: true, args: rawArgs };
  try {
    const parsed = JSON.parse(String(rawArgs));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `❌ Argumen tool '${fnName}' harus berupa objek JSON.` };
    }
    return { ok: true, args: parsed };
  } catch (err) {
    return {
      ok: false,
      error: `❌ Argumen JSON untuk tool '${fnName}' rusak (${err.message}). Perbaiki format JSON (escape kutip/newline) lalu panggil ulang.`
    };
  }
}

function isLiveSteeringEnabled() {
  return (process.env.LIVE_STEERING || "on").toLowerCase() !== "off";
}

function getActiveTurnState(sessionId) {
  if (sessionId === undefined || sessionId === null) return null;
  return activeTurnSessions.get(sessionId) || activeTurnSessions.get(String(sessionId)) || null;
}

/**
 * True bila sesi sedang menjalankan loop AI aktif dan masih bisa menerima arahan tengah-giliran (Live Steering).
 */
function canSteerActiveTurn(sessionId) {
  if (!isLiveSteeringEnabled()) return false;
  const ts = getActiveTurnState(sessionId);
  if (!ts || ts.cancelled || ts.finishing) return false;
  return Array.isArray(ts.steeringQueue) && ts.steeringQueue.length < MAX_STEERING_QUEUE;
}

/**
 * Menyuntikkan pesan baru user langsung ke giliran AI yang sedang berjalan tanpa harus antre penuh
 * (gaya Live Steering di Claude Code & Codex). Mengembalikan `true` jika diterima.
 */
function steerActiveTurn(sessionId, { text, messageId = null, persistFn = null } = {}) {
  const clean = String(text || "").trim();
  if (!clean || !canSteerActiveTurn(sessionId)) return false;
  const ts = getActiveTurnState(sessionId);
  if (!ts || ts.cancelled || ts.finishing) return false;

  ts.steeringQueue.push({
    text: clean,
    messageId,
    receivedAt: Date.now()
  });

  if (typeof persistFn === "function") {
    try {
      const p = Promise.resolve(persistFn());
      ts.persistedPromises.push(p);
    } catch (_) {}
  }

  if (typeof ts.onSteered === "function") {
    try {
      ts.onSteered(clean.replace(/\s+/g, " "));
    } catch (_) {}
  }
  return true;
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

/** Satu baris ringkas hasil tool untuk checkpoint dan draft progres. */
function firstResultLine(result) {
  const line = String(result || "").split("\n").find((l) => l.trim()) || "";
  return line.replace(EMOJI_RE, "").trim().slice(0, 120);
}

// Argumen kunci per langkah untuk jejak kerja (path lengkap, perintah, URL), karena `desc` hanya nama file.
const TRACE_ARG_KEYS = [
  "path",
  "file",
  "file_path",
  "target_path",
  "workdir",
  "command",
  "cmd",
  "url",
  "query",
  "pattern",
  "include",
  "offset",
  "start_line",
  "job_id",
  "pid",
  "name"
];

function traceArgs(fnArgs) {
  if (!fnArgs || typeof fnArgs !== "object") return "";
  const parts = [];
  for (const key of TRACE_ARG_KEYS) {
    const val = fnArgs[key];
    if (val === undefined || val === null || val === "" || typeof val === "object") continue;
    parts.push(`${key}=${String(val).replace(/\s+/g, " ").slice(0, 120)}`);
  }
  return parts.join(", ").slice(0, 200);
}

/** Ekor output tool yang gagal (pesan error/stack trace biasanya di akhir). */
function failureDetail(result) {
  const text = String(result || "").trim();
  if (!text) return "";
  return text.slice(-400).replace(/\s+/g, " ").trim();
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

async function executeAICompletionAndReply({ msg, sessionId, messages, userPromptForFiles, typing, transport = null }) {
  const chatId = msg.chat.id;
  const isPrivate = !transport && msg.chat?.type === "private" && Number(chatId) > 0;
  const activeBot = transport?.bot || ctx.bot;
  const stopTypingFn = transport?.stopTyping ? () => transport.stopTyping() : () => stopTyping(typing);
  const replyTextFn = transport?.replyText
    ? (text) => transport.replyText(text)
    : (text) => replyText(msg, text);
  const sendFinalFn = transport?.sendFinalAnswer
    ? (ans, meta) => transport.sendFinalAnswer(ans, meta)
    : (ans, meta) => sendRichLongMessage(chatId, ans, getSendOptions(msg), meta);
  const deliverFilesFn = transport?.deliverFiles
    ? (raw, prompt, mediaSent) => transport.deliverFiles(raw, prompt, mediaSent)
    : (raw, prompt, mediaSent) => handleGeneratedFiles(chatId, msg, raw, prompt, mediaSent);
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

  // Output tool utuh (sebelum dipangkas sliding window) untuk Mid-Turn Compression: tool_call_id -> teks.
  const originalToolOutputs = new Map();
  // Ukuran konteks dari usage.prompt_tokens asli API (cadangan: perkiraan karakter).
  const contextTracker = createContextTracker(model);
  // ID giliran: menghubungkan transkrip di chat_memory dengan jejak di .memory/turn_traces.json.
  const turnId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // Pesan terakhir input (pesan user pemicu). Posisinya dicari ulang tiap kali karena kompresi bisa membuang
  // transkrip riwayat di depannya; semua setelahnya adalah pesan giliran ini.
  const turnAnchor = messages[messages.length - 1];
  const turnStartIndex = () => {
    const idx = currentMessages.indexOf(turnAnchor);
    return idx >= 0 ? idx + 1 : currentMessages.length;
  };
  let totalSteeredCount = 0;
  const buildTranscript = () => {
    try {
      // Output tool lama di currentMessages mungkin sudah dipangkas batch; pakai versi utuh bila masih ada.
      const turnMsgs = currentMessages
        .slice(turnStartIndex())
        .map((m) =>
          m.role === "tool" && originalToolOutputs.has(m.tool_call_id)
            ? { ...m, content: originalToolOutputs.get(m.tool_call_id) }
            : m
        );
      return serializeTurnTranscript(turnMsgs, { turnId, steeredCount: totalSteeredCount });
    } catch (e) {
      console.warn(`[Transcript] Gagal menyusun transkrip giliran ${turnId}:`, e.message);
      return null;
    }
  };

  const checkpoint = (status) => {
    if (steps.length === 0) return;
    saveTurnCheckpoint(sessionId, { status, userRequest: userPromptForFiles, steps, lastAssistantNote });
    saveTurnTrace(sessionId, { status, userRequest: userPromptForFiles, steps, finalNote: lastAssistantNote, turnId });
    invalidateMemorySnapshot(sessionId);
  };

  let currentStreamAbort = null;
  const turnState = {
    cancelled: false,
    finishing: false,
    draftId: turnDraftId,
    startedAt: turnStartMs,
    userRequest: userPromptForFiles,
    model,
    round: 0,
    phase: "starting",
    phaseLabel: `Menghubungi ${formatModelLabel(model) || "AI"}`,
    phaseStartedAt: turnStartMs,
    activeToolName: null,
    activeToolJobId: null,
    lastStreamChunkAt: 0,
    steps,
    lastNarratorSummary: "",
    lastNarratorAt: 0,
    steeringQueue: [],
    persistedPromises: [],
    onSteered: null,
    saveInterruptedCheckpoint: () => {
      try { checkpoint("interrupted"); } catch (_) {}
    },
    abort: () => {
      if (currentStreamAbort) {
        try {
          currentStreamAbort.abort();
        } catch (_) {}
      }
    }
  };
  activeTurnSessions.set(sessionId, turnState);

  const setTurnPhase = (phase, phaseLabel, { toolName = null, jobId = null } = {}) => {
    turnState.phase = phase;
    turnState.phaseLabel = phaseLabel;
    turnState.phaseStartedAt = Date.now();
    turnState.activeToolName = toolName;
    turnState.activeToolJobId = jobId ? String(jobId).trim() : null;
  };

  // Di chat pribadi, push ke sendRichMessageDraft secara NON-BLOCKING (coalesced latest-only queue)
  // agar roundtrip HTTPS ke Telegram tidak pernah menahan eksekusi SSE stream maupun tool calls!
  let draftInFlight = null;
  let queuedDraftPayload = null;
  let draftClosed = false;

  const sendSingleRichDraft = (payloadOpts) => {
    if (draftClosed || !isPrivate || isDraftStreaming(chatId) || pendingAskCount(sessionId) > 0) {
      return Promise.resolve(false);
    }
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
    }).catch(() => false);
  };

  const pumpDraftQueue = () => {
    if (draftInFlight || !queuedDraftPayload || draftClosed) return;
    const next = queuedDraftPayload;
    queuedDraftPayload = null;
    draftInFlight = sendSingleRichDraft(next).finally(() => {
      draftInFlight = null;
      if (queuedDraftPayload && !draftClosed) pumpDraftQueue();
    });
  };

  const pushRichDraft = (payloadOpts) => {
    if (draftClosed || !isPrivate || isDraftStreaming(chatId) || pendingAskCount(sessionId) > 0) {
      return Promise.resolve(false);
    }
    queuedDraftPayload = payloadOpts;
    pumpDraftQueue();
    return draftInFlight || Promise.resolve(true);
  };

  // Tutup antrean draft sebelum mengirim jawaban final / stop agar tidak ada draft telat menimpa pesan akhir
  const closeAndDrainDrafts = async () => {
    draftClosed = true;
    queuedDraftPayload = null;
    if (draftInFlight) {
      await Promise.race([
        draftInFlight.catch(() => {}),
        new Promise((r) => setTimeout(r, 1500))
      ]);
    }
  };

  // Pemantau progres 3-lapis: Lapis 1 heartbeat draft 0-token (~10s) + Lapis 3 AI Narrator read-only (>90s)
  const progressMonitor = createTurnProgressMonitor({
    sessionId,
    turnState,
    isPrivate,
    client,
    onHeartbeatDraft: (statusText) => pushRichDraft({ statusText }),
    onGroupStatus: !isPrivate
      ? (richMd) =>
          transport
            ? replyTextFn(richMarkdownToLegacyFallback(richMd))
            : replyRich(msg, richMd)
      : null
  });

  turnState.onSteered = (preview) => {
    if (isPrivate && !isDraftStreaming(chatId)) {
      pushRichDraft({
        statusText: `🧭 Arahan baru diterima ("${preview.slice(0, 48)}") — menyesuaikan setelah langkah ini...`
      }).catch(() => {});
    }
  };

  const consumeSteeringQueue = async () => {
    if (!turnState.steeringQueue.length || turnState.cancelled) return false;
    const batch = turnState.steeringQueue.splice(0);
    totalSteeredCount += batch.length;
    const combinedText = batch
      .map((b, idx) => (batch.length > 1 ? `(${idx + 1}) ${b.text}` : b.text))
      .join("\n\n");
    activateSessionToolsFromUserText(sessionId, combinedText);
    const preview = combinedText.replace(/\s+/g, " ").slice(0, 90);

    stepIndex++;
    steps.push({
      n: stepIndex,
      desc: `menerima arahan susulan user: "${preview}"`,
      ok: true,
      result:
        batch.length > 1
          ? `${batch.length} pesan arahan disisipkan ke giliran aktif`
          : "Disisipkan langsung ke giliran aktif"
    });

    currentMessages.push({
      role: "user",
      content:
        `[🧭 Arahan Baru dari User di Tengah Pengerjaan — sesuaikan rencana & langkahmu dengan instruksi terbaru ini]:\n\n` +
        combinedText
    });

    if (typeof doomGuard.reset === "function") doomGuard.reset();

    if (isPrivate && !isDraftStreaming(chatId)) {
      pushRichDraft({
        statusText: `🧭 Menyesuaikan pekerjaan dengan arahan barumu...`
      });
    }
    return true;
  };

  try {
    // Di chat pribadi, matikan typing biasa dan tampilkan placeholder native <tg-thinking> seketika (non-blocking)!
    if (isPrivate && !isDraftStreaming(chatId)) {
      stopTyping(typing);
      pushRichDraft({ statusText: `🧠 Menghubungi ${model || "AI"}...` });
    }

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      turnState.round = round + 1;
      turnState.model = model;
      // Cek apakah user menekan tombol Stop native atau mengirim /stop
      if (turnState.cancelled) {
        turnState.finishing = true;
        console.log(`[Tool Loop] Dihentikan oleh user di sesi ${sessionId}`);
        stopTypingFn();
        await closeAndDrainDrafts();
        checkpoint("stopped");
        await replyTextFn(
          "🛑 Pekerjaan mandiri AI berhasil dihentikan atas permintaanmu." +
            (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
        );
        return;
      }

      if (round > 0 && turnState.steeringQueue.length > 0) {
        await consumeSteeringQueue();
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
      let assistantReasoningSignature = "";
      let assistantReasoningDetails = null;
      let toolCalls = [];

      // 1. Streaming real-time dengan kaskade otomatis lintas-provider (Utama -> Fallback 1 -> Fallback 2 -> ...)
      // Model/provider yang berhasil menjawab otomatis menjadi `model` aktif untuk sisa giliran & teks footer!
      const streamChain = getModelChain(model);
      if (streamChain.length === 0 && model) streamChain.push(model);

      for (let mIdx = 0; mIdx < streamChain.length; mIdx++) {
        const candidateSpec = streamChain[mIdx];
        const { client: candidateClient, target: candidateTarget } = getClientForModel(candidateSpec, client);
        const candidateModel = candidateTarget.modelName || candidateSpec;
        const candidateLabel = formatModelLabel(candidateSpec);
        assistantContent = "";
        assistantReasoning = "";
        assistantReasoningSignature = "";
        assistantReasoningDetails = null;
        toolCalls = [];

        if (mIdx > 0 && isPrivate && !isDraftStreaming(chatId)) {
          pushRichDraft({
            statusText: `🔄 Model sebelumnya gangguan — beralih ke ${candidateLabel}...`
          });
        }

        currentStreamAbort = new AbortController();
        turnState.model = candidateSpec;
        setTurnPhase("streaming", `Bernalar (${candidateLabel})`);
        contextTracker.setModel(candidateModel);
        contextTracker.noteRequest(estimateMessagesChars(currentMessages));
        try {
          const stream = await candidateClient.chat.completions.create(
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

          for await (const chunk of withStreamIdleWatchdog(stream, { abortController: currentStreamAbort })) {
            turnState.lastStreamChunkAt = Date.now();
            if (turnState.cancelled) {
              currentStreamAbort.abort();
              break;
            }

            // Chunk usage biasanya datang terakhir dengan choices kosong (stream_options.include_usage).
            if (chunk.usage) contextTracker.noteUsage(chunk.usage);

            const choice = chunk.choices && chunk.choices[0];
            if (!choice) continue;

            const delta = choice.delta || {};
            const rDelta = extractDeltaText(delta.reasoning_content || delta.reasoning);
            const cDelta = extractDeltaText(delta.content);

            if (rDelta) assistantReasoning += rDelta;
            if (typeof delta.reasoning_signature === "string" && delta.reasoning_signature) {
              assistantReasoningSignature += delta.reasoning_signature;
            }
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
                pushRichDraft({
                  content: assistantContent,
                  reasoning: assistantReasoning,
                  statusText: assistantContent ? "" : `💭 Sedang bernalar (${candidateLabel})...`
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
          recordModelSuccess(candidateSpec);
          model = candidateSpec; // Kunci ke spec (provider:model) yang benar-benar berhasil menjawab!
          isStreamSuccess = true;
          break;
        } catch (streamErr) {
          if (turnState.cancelled) {
            model = candidateSpec;
            isStreamSuccess = true; // sengaja di-abort oleh tombol Stop / /stop
            break;
          }
          recordModelFailure(candidateSpec, streamErr);
          const nextCandidate = streamChain[mIdx + 1];
          console.warn(
            `[Stream AI] Model '${candidateLabel}' gagal (${streamErr.message})${
              nextCandidate ? `; mencoba fallback '${formatModelLabel(nextCandidate)}'...` : ""
            }`
          );
        } finally {
          currentStreamAbort = null;
        }
      }

      // Jika user menekan Stop saat teks sedang mengalir, simpan & kirim jawaban parsialnya dengan rapi!
      if (turnState.cancelled) {
        turnState.finishing = true;
        stopTypingFn();
        if (turnState.persistedPromises.length > 0) {
          await Promise.allSettled(turnState.persistedPromises);
        }
        if (assistantContent.trim() || assistantReasoning.trim()) {
          const elapsedSec = ((Date.now() - turnStartMs) / 1000).toFixed(1);
          const partialText = assistantContent.trim() || "_Generasi dihentikan saat proses berpikir._";
          const sentPartial = await sendFinalFn(partialText, {
            reasoning: assistantReasoning,
            steps,
            footer: `Dihentikan pengguna • ${model} • ${elapsedSec}s`,
            showThinking: SHOW_THINKING_ON,
            showSteps: SHOW_STEPS_ON
          });
          const partialMemId = transport ? null : sentPartial?.message_id;
          await saveMemory(sessionId, "assistant", partialText, partialMemId, { transcript: buildTranscript() });
          appendRawLog(sessionId, "assistant", partialText, { messageId: partialMemId });
          saveTurnTrace(sessionId, { status: "stopped", userRequest: userPromptForFiles, steps, finalNote: partialText, turnId });
          invalidateMemorySnapshot(sessionId);
          return;
        }
        checkpoint("stopped");
        await replyTextFn(
          "🛑 Pekerjaan mandiri AI berhasil dihentikan atas permintaanmu." +
            (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
        );
        return;
      }

      // 2. Fallback non-streaming jika stream gagal (dilengkapi Auto-Retry Exponential Backoff)
      if (!isStreamSuccess) {
        setTurnPhase("streaming", `Menghubungi fallback (${formatModelLabel(model)})`);
        contextTracker.noteRequest(estimateMessagesChars(currentMessages));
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
          contextTracker.setModel(resolveModelTarget(model).modelName || model);
          if (fallbackRes.usage) contextTracker.noteUsage(fallbackRes.usage);
          const choice = fallbackRes.choices[0];
          assistantContent = choice.message?.content || "";
          assistantReasoning = extractDeltaText(choice.message?.reasoning_content || choice.message?.reasoning);
          assistantReasoningSignature = typeof choice.message?.reasoning_signature === "string" ? choice.message.reasoning_signature : "";
          assistantReasoningDetails = choice.message?.reasoning_details || null;
          toolCalls = choice.message?.tool_calls || [];
        } catch (fallbackErr) {
          console.error("[AI Fallback] Gagal total:", fallbackErr.message);
          stopTypingFn();
          checkpoint("error");
          await replyTextFn(
            "Terjadi kesalahan saat menghubungi AI." +
              (steps.length ? `\n\n${steps.length} langkah yang sudah dikerjakan tercatat; ketik *lanjutkan* untuk meneruskan.` : "")
          );
          return;
        }
      }

      // Tidak ada tool call = jawaban final (kecuali ada arahan Live Steering yang baru masuk saat model menjawab!)
      if (!toolCalls || toolCalls.length === 0) {
        if (turnState.steeringQueue.length > 0 && !turnState.cancelled) {
          if (assistantContent.trim()) {
            lastAssistantNote = assistantContent.trim();
            currentMessages.push({
              role: "assistant",
              content: assistantContent,
              ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
              ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {}),
              ...(assistantReasoningDetails ? { reasoning_details: assistantReasoningDetails } : {})
            });
          }
          await consumeSteeringQueue();
          continue;
        }
        turnState.finishing = true;
        rawAnswer = assistantContent;
        finalReasoning = assistantReasoning;
        finalAnswerReceived = true;
        break;
      }

      if (assistantContent.trim()) lastAssistantNote = assistantContent.trim();

      // Pertahankan reasoning_content, reasoning_signature, & reasoning_details untuk replay thinking
      const assistantMsg = {
        role: "assistant",
        content: assistantContent || null,
        tool_calls: toolCalls,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
        ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {}),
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
        bot: activeBot,
        shouldAbort: () => Boolean(turnState.cancelled),
        onMediaSent: (type) => {
          if (type === "photo") turnMediaSent.photos++;
          if (type === "file") turnMediaSent.files++;
        },
        onSubagentProgress: ({ role, tool, args }) => {
          const subDesc = `Subagent (${role}): ${describeToolCall(tool, args)}`;
          setTurnPhase("subagent", subDesc, { toolName: tool, jobId: args?.job_id || null });
          if (isPrivate) {
            pushRichDraft({
              statusText: `🤖 ${subDesc}...`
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
          const parsed = parseToolArgsStrict(fnName, toolCall.function?.arguments || "{}");
          const fnArgs = parsed.ok ? parsed.args : {};
          stepIndex++;
          const langkah = describeToolCall(fnName, fnArgs);
          return { toolCall, fnName, fnArgs, parseError: parsed.ok ? null : parsed.error, stepNo: stepIndex, langkah };
        });

        const ringkasanParalel = prepared.map((p) => p.langkah).join(" · ").slice(0, 180);
        setTurnPhase("tool", `${prepared.length} tool paralel: ${ringkasanParalel}`);
        if (isPrivate) {
          pushRichDraft({
            statusText: `⚡ Menjalankan ${prepared.length} tool paralel: ${ringkasanParalel}...`
          });
        }

        const results = await Promise.all(
          prepared.map(async (item) => {
            if (item.parseError) return item.parseError;
            console.log(`[Agent Tool Parallel] Executing: ${item.fnName}(${redactSecrets(JSON.stringify(item.fnArgs)).slice(0, 200)})`);
            const res = await executeTool(item.fnName, item.fnArgs, toolCtx);
            console.log(`[Agent Tool Parallel] Result (${item.fnName}): ${redactSecrets(res).slice(0, 200)}...`);
            return res;
          })
        );

        for (let i = 0; i < prepared.length; i++) {
          const item = prepared[i];
          const result = results[i];
          const ok = !isFailedResult(result);
          const ringkas = firstResultLine(result);
          steps.push({
            n: item.stepNo,
            desc: item.langkah.slice(0, 140),
            ok,
            result: ringkas,
            args: traceArgs(item.fnArgs),
            ...(ok ? {} : { detail: failureDetail(result) })
          });
          roundExecuted.push({ name: item.fnName, args: item.fnArgs, result, ok });
          currentMessages.push({ role: "tool", tool_call_id: item.toolCall.id, content: result });
          originalToolOutputs.set(item.toolCall.id, result);
        }

        if (isPrivate) {
          pushRichDraft({ statusText: `🧠 Menganalisis hasil ${prepared.length} tool...` });
        }
      } else {
        for (const toolCall of toolCalls) {
          if (turnState.cancelled) break;

          const fnName = toolCall.function?.name;
          const parsed = parseToolArgsStrict(fnName, toolCall.function?.arguments || "{}");
          const fnArgs = parsed.ok ? parsed.args : {};

          stepIndex++;
          const langkah = describeToolCall(fnName, fnArgs);
          setTurnPhase("tool", langkah, { toolName: fnName, jobId: fnArgs?.job_id || null });
          if (isPrivate && fnName !== "ask_user") {
            const actionText =
              langkah.startsWith("men") || langkah.startsWith("mem") || langkah.startsWith("ber")
                ? `⚡ Sedang ${langkah}...`
                : `⚡ Sedang melakukan ${langkah}...`;
            pushRichDraft({ statusText: actionText });
          } else if (fnName === "ask_user") {
            queuedDraftPayload = null;
          }

          let result;
          if (!parsed.ok) {
            result = parsed.error;
          } else {
            console.log(`[Agent Tool] Executing: ${fnName}(${redactSecrets(JSON.stringify(fnArgs)).slice(0, 200)})`);
            result = await executeTool(fnName, fnArgs, toolCtx);
            console.log(`[Agent Tool] Result (${fnName}): ${redactSecrets(result).slice(0, 200)}...`);
          }

          const ok = !isFailedResult(result);
          const ringkas = firstResultLine(result);
          steps.push({
            n: stepIndex,
            desc: langkah.slice(0, 140),
            ok,
            result: ringkas,
            args: traceArgs(fnArgs),
            ...(ok ? {} : { detail: failureDetail(result) })
          });
          roundExecuted.push({ name: fnName, args: fnArgs, result, ok });

          if (isPrivate) {
            const prefix = ok ? "✅ Selesai: " : "⚠️ Gagal: ";
            const draftDetail = ringkas ? `${prefix}${langkah} (${ringkas.slice(0, 60)})` : `${prefix}${langkah}...`;
            pushRichDraft({ statusText: draftDetail });
          }

          currentMessages.push({ role: "tool", tool_call_id: toolCall.id, content: result });
          originalToolOutputs.set(toolCall.id, result);
        }
      }

      // Tarik arahan Live Steering yang masuk selama eksekusi tool agar langsung terbawa di ronde berikutnya
      if (turnState.steeringQueue.length > 0 && !turnState.cancelled) {
        await consumeSteeringQueue();
      } else {
        // Smart Anti-Doom-Loop Check: tegur pada 3x pengulangan identik, rem darurat pada 6x pengulangan identik
        const loopCheck = doomGuard.recordRound(roundExecuted);
        if (loopCheck.status === "warn" && loopCheck.warningMessage) {
          console.warn(`[Doom-Loop Guard] Sesi ${sessionId}: peringatan streak identik (${loopCheck.streak}x).`);
          currentMessages.push({ role: "user", content: loopCheck.warningMessage });
        } else if (loopCheck.status === "abort") {
          console.warn(`[Doom-Loop Guard] Sesi ${sessionId}: menghentikan paksa loop macet (${loopCheck.reason})`);
          doomLoopReason = loopCheck.reason;
          turnState.finishing = true;
          break;
        }
      }

      pruneToolOutputsBatchCacheSafe(currentMessages);
      await maybeCompressMidTurnMessages(currentMessages, {
        client,
        model,
        sessionId,
        thresholdChars: contextTracker.thresholdChars(),
        originalToolOutputs,
        turnStartIdx: turnStartIndex()
      });
    }

    turnState.finishing = true;
    stopTypingFn();
    if (finalAnswerReceived) {
      saveTurnTrace(sessionId, {
        status: "done",
        userRequest: userPromptForFiles,
        steps,
        finalNote: cleanFileTags(rawAnswer || "").trim(),
        turnId
      });
    }
    // Segarkan frozen snapshot di akhir giliran agar pembaruan memori yang ditulis selama giliran ini siap untuk giliran berikutnya
    invalidateMemorySnapshot(sessionId);

    // 3. Siapkan jawaban final (TANPA merusak GFM **bold** atau ### heading agar sendRichMessage merendernya sempurna!)
    let answer = redactSecrets(cleanFileTags(rawAnswer).trim());
    if (!answer && rawAnswer) answer = redactSecrets(rawAnswer.trim());
    if (!answer && finalReasoning) answer = redactSecrets(finalReasoning.trim());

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

    await closeAndDrainDrafts();
    const sent = await sendFinalFn(answer, {
      reasoning: finalReasoning,
      steps,
      footer: footerText,
      showThinking: SHOW_THINKING_ON,
      showSteps: SHOW_STEPS_ON
    });

    if (turnState.persistedPromises.length > 0) {
      await Promise.allSettled(turnState.persistedPromises);
    }

    const transcript = buildTranscript();
    const memoryMsgId = transport ? null : sent?.message_id;
    if (memoryMsgId) {
      await saveMemory(sessionId, "assistant", answer, memoryMsgId, { transcript });
      appendRawLog(sessionId, "assistant", answer, { messageId: memoryMsgId });
    } else {
      await saveMemory(sessionId, "assistant", answer, null, { transcript });
      appendRawLog(sessionId, "assistant", answer);
    }

    // Memori semantik (RAG): jawaban final masuk indeks pencarian. Fire-and-forget.
    ingestChatMessage(sessionId, "assistant", answer).catch((e) =>
      console.warn("[Knowledge] ingest jawaban gagal:", e.message)
    );

    // 4. Otomatis buat & kirim file atau ZIP jika diminta
    await deliverFilesFn(rawAnswer, userPromptForFiles, turnMediaSent);

    // 5. Padatkan riwayat ke Summary di background jika obrolan sudah banyak
    triggerBackgroundCompaction(sessionId);
  } finally {
    draftClosed = true;
    queuedDraftPayload = null;
    progressMonitor.stop();
    turnState.finishing = true;
    if (activeTurnSessions.get(sessionId) === turnState) activeTurnSessions.delete(sessionId);
  }
}

module.exports = {
  activeTurnSessions,
  canSteerActiveTurn,
  steerActiveTurn,
  pruneToolOutputsSlidingWindow,
  pruneToolOutputsBatchCacheSafe,
  executeAICompletionAndReply,
  firstResultLine,
  isFailedResult,
  traceArgs,
  failureDetail
};
