/**
 * subagentManager.js — Sistem Orchestrasi Subagent Mandiri (Ala Antigravity) untuk Nroz AI
 *
 * Mengelola pendelegasian tugas dari Lead Agent ke Subagent spesialis (Coder, Researcher, Tester)
 * dengan context window terisolasi, hemat token, dan anti-amnesia.
 */

const path = require("path");
const fs = require("fs");
const { createHermesClient } = require("./lib/hermesClient");
const { createChatCompletionWithRetry, getClient, getConfig } = require("./bot/config");

const SUBAGENT_ALLOWED_TOOL_NAMES = new Set([
  "run_command",
  "check_command_output",
  "wait_command_output",
  "run_code",
  "file_read",
  "file_write",
  "file_edit",
  "file_list",
  "code_search",
  "workspace_undo",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "save_knowledge",
  "read_skill",
  "save_skill",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_take_screenshot",
  "browser_snapshot",
  "browser_wait_for",
  "browser_close",
  "sequentialthinking",
  "sequential_thinking"
]);

const SUBAGENT_PARALLEL_SAFE_TOOLS = new Set([
  "file_read",
  "file_list",
  "code_search",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "read_skill",
  "check_command_output"
]);

/**
 * System prompt khusus per peran subagent (mendukung Preset & Peran Kustom Dinamis)
 * @param {string} role - Nama peran (misal: "coder", "researcher", atau custom seperti "DevOps Engineer", "Data Analyst")
 * @param {string} [roleDescription] - Deskripsi persona dan tanggung jawab khusus yang ditentukan Lead Agent
 */
function getSubagentSystemPrompt(role, roleDescription = null) {
  const cleanRole = String(role || "Spesialis Teknis").trim();
  const base =
    `Kamu adalah Subagent Spesialis: "${cleanRole}" di dalam sistem Nroz AI yang bekerja di lingkungan Linux VPS (Persistent Docker Sandbox).\n` +
    "Folder kerjamu ter-mount sebagai /workspace di dalam sandbox container.\n" +
    "- uploads/   : file mentah dari user (read-only referensi)\n" +
    "- work/      : area utama kamu ngoding, eksperimen, install paket, jalankan script/server\n" +
    "- artifacts/ : tempat menyimpan file hasil jadi final\n\n" +
    "ATURAN MUTLAK:\n" +
    "1. Kerjakan tugas secara mandiri dan tuntas menggunakan tools yang tersedia.\n" +
    "2. Jangan pernah menulis placeholder seperti '// TODO' atau '// tambahkan di sini'. Tulis kode/konten yang lengkap.\n" +
    "3. Setelah tugas selesai tuntas, berikan laporan akhir yang padat, jelas, dan faktual tentang apa yang telah kamu kerjakan (file yang dibuat, status pengujian, dan instruksi selanjutnya untuk Lead Agent).\n";

  const lower = cleanRole.toLowerCase();

  // Preset 1: Coder
  if (lower === "coder" || lower === "builder" || lower === "programmer" || lower === "software engineer") {
    return (
      base +
      "\nPeran Spesialis: CODER / BUILDER (Software Engineer)\n" +
      "Fokus utamamu adalah merancang arsitektur kode, membuat/mengedit file proyek di /workspace/work/, " +
      "menginstall paket dependensi bila dibutuhkan (via run_command), dan memastikan kode tidak ada error sintaks." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  // Preset 2: Researcher
  if (lower === "researcher" || lower === "analyzer" || lower === "analyst") {
    return (
      base +
      "\nPeran Spesialis: RESEARCHER / ANALYZER (Information Specialist)\n" +
      "Fokus utamamu adalah melakukan penelusuran informasi mendalam dari web (web_search, read_url) " +
      "atau membedah dokumen/file di /workspace (file_read, file_list). " +
      "Sajikan ringkasan temuan yang akurat, terstruktur, padat, dan bebas dari halusinasi." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  // Preset 3: Tester / QA
  if (lower === "tester" || lower === "auditor" || lower === "qa") {
    return (
      base +
      "\nPeran Spesialis: TESTER / AUDITOR (Quality Assurance & Debugger)\n" +
      "Fokus utamamu adalah menguji kode, memeriksa apakah server/service berjalan (run_command, http_request), " +
      "mencari bug atau kelemahan sistem, dan melaporkan secara presisi letak kesalahan beserta solusi perbaikannya." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  // DINAMIS: Peran Kustom yang diciptakan bebas oleh Lead Agent
  return (
    base +
    `\nPeran Kustom Dinamis: ${cleanRole.toUpperCase()}\n` +
    (roleDescription
      ? `Deskripsi Persona & Tanggung Jawab Khusus Peran Ini:\n${roleDescription.trim()}\n`
      : `Sebagai spesialis ahli di bidang "${cleanRole}", selesaikan tugas dengan standar profesional terbaik dan pendekatan metodis yang tepat.`)
  );
}

/**
 * Fallback client jika tidak di-pass dari context
 */
function getDefaultClientAndModel() {
  const activeCfg = getConfig ? getConfig() : null;
  if (activeCfg && (activeCfg.apiKey || activeCfg.baseUrl)) {
    return {
      client: getClient(),
      model: activeCfg.model || process.env.MODEL || "deepseek-v4.1-flash"
    };
  }

  const configFile = path.join(__dirname, "config.json");
  let apiKey = process.env.API_KEY || "";
  let baseUrl = (process.env.BASE_URL || "").replace(/\/+$/, "");
  let model = process.env.MODEL || "deepseek-v4.1-flash";
  let apiMode = process.env.API_MODE || "auto";
  let reasoningEffort = process.env.REASONING_EFFORT || "auto";

  try {
    if (fs.existsSync(configFile)) {
      const cfg = JSON.parse(fs.readFileSync(configFile, "utf-8"));
      if (cfg.apiKey) apiKey = cfg.apiKey;
      if (cfg.baseUrl) baseUrl = cfg.baseUrl.replace(/\/+$/, "");
      if (cfg.model) model = cfg.model;
      if (cfg.apiMode) apiMode = cfg.apiMode;
      if (cfg.reasoningEffort) reasoningEffort = cfg.reasoningEffort;
    }
  } catch (_) {}

  const client = createHermesClient({ apiKey, baseURL: baseUrl, apiMode, reasoningEffort });
  return { client, model };
}

/**
 * Memangkas output tool-calling yang sudah lampau untuk subagent
 */
function pruneToolOutputsSlidingWindow(messages, keepRecent = 6) {
  let toolCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") {
      toolCount++;
      if (toolCount > keepRecent) {
        if (typeof m.content === "string" && m.content.length > 150) {
          const firstLine = m.content.split("\n").find((l) => l.trim()) || "Selesai";
          const isError = m.content.includes("❌");
          const statusText = isError ? "[Hasil lampau: Error]" : "[Hasil lampau: Selesai]";
          m.content = `${statusText} — ${firstLine.slice(0, 100)}`;
        }
      }
    }
  }
}

/**
 * Menjalankan Subagent mandiri dengan isolated context loop
 * @param {object} params
 * @param {string} params.role - "coder" | "researcher" | "tester" | "general"
 * @param {string} params.task - Instruksi tugas lengkap
 * @param {string} [params.sessionId="default"] - ID sesi user Telegram
 * @param {number} [params.maxRounds=20] - Maksimal langkah tool loop (default: 20, max: 50)
 * @param {object} [params.client] - OpenAI instance
 * @param {string} [params.model] - Nama model LLM
 * @param {Function} [params.onProgress] - Callback progress untuk draft Telegram
 * @param {Function} params.executeTool - Fungsi eksekutor tool dari agentTools.js
 * @param {Array} params.allToolDefinitions - Seluruh definisi tool dari agentTools.js
 */
async function runSubagent({
  role = "general",
  roleDescription = null,
  task,
  sessionId = "default",
  maxRounds = 10,
  client,
  model,
  onProgress,
  executeTool,
  allToolDefinitions = []
}) {
  if (!task || typeof task !== "string" || !task.trim()) {
    throw new Error("Instruksi tugas (task) untuk subagent wajib diisi.");
  }

  // Siapkan client dan model
  let activeClient = client;
  let activeModel = model;
  if (!activeClient || !activeModel) {
    const fallback = getDefaultClientAndModel();
    activeClient = activeClient || fallback.client;
    activeModel = activeModel || fallback.model;
  }

  // Filter tools: subagent hanya boleh mengakses tool teknis dasar (TIDAK boleh memanggil delegate_task lagi)
  const allowedTools = allToolDefinitions.filter(
    (t) => t.type === "function" && SUBAGENT_ALLOWED_TOOL_NAMES.has(t.function?.name)
  );

  const cleanRole = String(role || "general").trim();
  const systemPrompt = getSubagentSystemPrompt(cleanRole, roleDescription);
  const currentMessages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `Instruksi tugas yang harus kamu selesaikan:\n\n${task.trim()}` }
  ];

  const safeMaxRounds = Math.max(1, Math.min(Number(maxRounds) || 20, 50));
  let finalReport = "";
  let roundsUsed = 0;

  console.log(`[Subagent: ${cleanRole}] Memulai tugas untuk sesi ${sessionId} (maks ${safeMaxRounds} langkah)...`);

  const subSessionScope = `${sessionId}__sub_${cleanRole}`;

  for (let round = 1; round <= safeMaxRounds; round++) {
    roundsUsed = round;

    let res;
    try {
      res = await createChatCompletionWithRetry(
        activeClient,
        {
          model: activeModel,
          messages: currentMessages,
          tools: allowedTools,
          stream: false
        },
        { maxAttempts: 3, baseDelayMs: 1500, label: `Subagent:${cleanRole}`, reqOpts: { sessionId: subSessionScope } }
      );
    } catch (apiErr) {
      console.error(`[Subagent: ${cleanRole}] Gagal memanggil LLM pada langkah ${round}:`, apiErr.message);
      return {
        success: false,
        role: cleanRole,
        report: `❌ Subagent ${cleanRole} mengalami kendala API LLM: ${apiErr.message}`,
        roundsUsed
      };
    }

    const choice = res.choices[0];
    const message = choice?.message;
    const assistantContent = message?.content || "";
    const assistantReasoning = message?.reasoning_content || message?.reasoning || "";
    const toolCalls = message?.tool_calls || [];

    // Jika tidak ada tool calls, subagent telah menyelesaikan tugasnya dan memberikan laporan
    if (!toolCalls || toolCalls.length === 0) {
      finalReport = assistantContent || "(Subagent menyelesaikan tugas tanpa catatan teks tambahan)";
      console.log(`[Subagent: ${cleanRole}] ✅ Tugas selesai pada langkah ${round}!`);
      break;
    }

    // Catat pesan assistant dengan tool_calls (+ reasoning_content ala Hermes) ke memory terisolasi subagent
    currentMessages.push({
      role: "assistant",
      content: assistantContent || null,
      tool_calls: toolCalls,
      ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
      ...(message?.reasoning_details ? { reasoning_details: message.reasoning_details } : {})
    });

    // Jalankan tool calls (secara paralel jika semuanya tool baca/query independen)
    const canRunParallel =
      toolCalls.length > 1 && toolCalls.every((tc) => SUBAGENT_PARALLEL_SAFE_TOOLS.has(tc.function?.name));

    const runSingleSubagentTool = async (tc) => {
      const fnName = tc.function?.name;
      let fnArgs = {};
      try {
        fnArgs = JSON.parse(tc.function?.arguments || "{}");
      } catch (_) {
        fnArgs = {};
      }

      if (!SUBAGENT_ALLOWED_TOOL_NAMES.has(fnName)) {
        return {
          role: "tool",
          tool_call_id: tc.id,
          content: `❌ Akses ditolak: Subagent tidak memiliki izin memanggil tool '${fnName}'.`
        };
      }

      console.log(`[Subagent: ${cleanRole}] Step ${round}/${safeMaxRounds} -> ${fnName}(${JSON.stringify(fnArgs).slice(0, 100)})`);

      if (typeof onProgress === "function") {
        try {
          onProgress({
            role: cleanRole,
            step: round,
            total: safeMaxRounds,
            tool: fnName,
            args: fnArgs
          });
        } catch (_) {}
      }

      let toolResult = "";
      try {
        toolResult = await executeTool(fnName, fnArgs, { sessionId, client: activeClient, model: activeModel });
      } catch (execErr) {
        toolResult = `❌ Error saat menjalankan tool ${fnName}: ${execErr.message}`;
      }

      return {
        role: "tool",
        tool_call_id: tc.id,
        content: String(toolResult)
      };
    };

    if (canRunParallel) {
      const toolMessages = await Promise.all(toolCalls.map((tc) => runSingleSubagentTool(tc)));
      currentMessages.push(...toolMessages);
    } else {
      for (const tc of toolCalls) {
        const msgObj = await runSingleSubagentTool(tc);
        currentMessages.push(msgObj);
      }
    }

    // Pangkas output tool lama secara sliding window
    pruneToolOutputsSlidingWindow(currentMessages, 6);
  }

  // Jika sampai batas langkah belum ada jawaban final, minta subagent merangkum hasil kerjanya
  if (!finalReport) {
    try {
      console.warn(`[Subagent: ${cleanRole}] Batas ${safeMaxRounds} langkah tercapai. Meminta rangkuman akhir...`);
      currentMessages.push({
        role: "user",
        content: "Batas langkah tugas telah tercapai. Berikan ringkasan padat dari apa saja yang sudah berhasil kamu selesaikan dan statusnya saat ini."
      });

      const summaryRes = await createChatCompletionWithRetry(
        activeClient,
        {
          model: activeModel,
          messages: currentMessages,
          stream: false
        },
        { maxAttempts: 2, baseDelayMs: 1000, label: `SubagentSummary:${cleanRole}`, reqOpts: { sessionId: subSessionScope } }
      );

      finalReport = summaryRes.choices[0]?.message?.content?.trim() || "⚠️ Subagent menyelesaikan langkah kerja namun belum menghasilkan kesimpulan lengkap.";
    } catch (e) {
      finalReport = "⚠️ Batas langkah pengerjaan tercapai sebelum subagent memberikan laporan lengkap.";
    }
  }

  return {
    success: true,
    role: cleanRole,
    report: finalReport,
    roundsUsed
  };
}

const MAX_PARALLEL_SUBAGENTS = 4;

/**
 * Menjalankan beberapa Subagent sekaligus secara paralel (Swarm / Map-Reduce).
 * @param {object} params
 * @param {Array<{role: string, role_description?: string, task: string, max_rounds?: number}>} params.tasks
 * @param {string} [params.sessionId="default"]
 * @param {object} [params.client]
 * @param {string} [params.model]
 * @param {Function} [params.onProgress]
 * @param {Function} params.executeTool
 * @param {Array} params.allToolDefinitions
 */
async function runParallelSubagents({
  tasks = [],
  sessionId = "default",
  client,
  model,
  onProgress,
  executeTool,
  allToolDefinitions = []
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("Parameter 'tasks' harus berupa array minimal 1 tugas subagent.");
  }
  if (tasks.length > MAX_PARALLEL_SUBAGENTS) {
    throw new Error(`Maksimal ${MAX_PARALLEL_SUBAGENTS} subagent paralel dalam satu panggilan.`);
  }

  for (let i = 0; i < tasks.length; i++) {
    const item = tasks[i];
    if (!item || typeof item !== "object" || !item.task || !String(item.task).trim()) {
      throw new Error(`Tugas subagent ke-${i + 1} wajib memiliki properti 'task' yang tidak kosong.`);
    }
  }

  const settled = await Promise.allSettled(
    tasks.map((item, idx) => {
      const cleanRole = String(item.role || "general").trim();
      const label = `${cleanRole}#${idx + 1}`;
      return runSubagent({
        role: cleanRole,
        roleDescription: item.role_description || null,
        task: String(item.task),
        sessionId,
        maxRounds: item.max_rounds || 10,
        client,
        model,
        onProgress:
          typeof onProgress === "function"
            ? (prog) => onProgress({ ...prog, role: label })
            : undefined,
        executeTool,
        allToolDefinitions
      });
    })
  );

  return settled.map((res, idx) => {
    const cleanRole = String(tasks[idx]?.role || "general").trim();
    if (res.status === "fulfilled") {
      return res.value;
    }
    return {
      success: false,
      role: cleanRole,
      report: `❌ Subagent ${cleanRole} gagal dieksekusi: ${res.reason?.message || res.reason}`,
      roundsUsed: 0
    };
  });
}

module.exports = {
  runSubagent,
  runParallelSubagents,
  MAX_PARALLEL_SUBAGENTS,
  getSubagentSystemPrompt,
  SUBAGENT_ALLOWED_TOOL_NAMES
};
