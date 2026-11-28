/**
 * subagentManager.js — Sistem Orchestrasi Subagent Mandiri Generasi v2 (Hermes × Antigravity)
 *
 * Fitur:
 * - Resumable Subagent (`agent_id` / `resume_id` ala Hermes `delegate_tool_resumable.py`):
 *   Lead Agent dapat melanjutkan percakapan/revisi ke subagent yang sama tanpa mengulang konteks dari nol!
 * - Full V4A Coding Tools: Subagent kini memiliki akses penuh ke `apply_patch`, `todo_list`, `process_session`,
 *   `vision_analyze`, dan `extract_document`.
 * - Model Routing (`model_override`): Lead Agent dapat memilih model spesifik per subagent bila diinginkan.
 * - Isolated Git Worktree Swarm (`use_worktree: true` ala Hermes `subagent_worktree.py`):
 *   Membuat branch & git worktree terisolasi (`/workspace/.worktrees/<agent_id>`) agar banyak subagent coder paralel
 *   tidak pernah saling menimpa file!
 */

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { createHermesClient } = require("./lib/hermesClient");
const { createChatCompletionWithRetry, getClient, getConfig } = require("./bot/config");
const { resolveInWorkspace } = require("./lib/pathGuard");
const { createDoomLoopTracker } = require("./lib/doomLoopGuard");

const SUBAGENT_ALLOWED_TOOL_NAMES = new Set([
  "run_command",
  "check_command_output",
  "wait_command_output",
  "process_session",
  "run_code",
  "file_read",
  "file_write",
  "file_edit",
  "apply_patch",
  "file_list",
  "code_search",
  "workspace_undo",
  "todo_list",
  "vision_analyze",
  "extract_document",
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
  "check_command_output",
  "extract_document",
  "vision_analyze"
]);

/** Penyimpanan riwayat subagent yang bisa di-resume: agentId -> state */
const resumableSubagents = new Map();
const MAX_STORED_SUBAGENTS = 40;
const SUBAGENT_TTL_MS = 6 * 3600 * 1000;

function pruneResumableSubagents() {
  const now = Date.now();
  for (const [id, st] of resumableSubagents.entries()) {
    if (now - st.updatedAt > SUBAGENT_TTL_MS) {
      resumableSubagents.delete(id);
    }
  }
  while (resumableSubagents.size > MAX_STORED_SUBAGENTS) {
    const oldestKey = resumableSubagents.keys().next().value;
    if (!oldestKey) break;
    resumableSubagents.delete(oldestKey);
  }
}

/**
 * Membuat Git Worktree terisolasi di `/workspace/.worktrees/<agentId>` dengan path `.git` relatif
 * sehingga git berfungsi identik baik di Host maupun di dalam Container Docker (`/workspace`).
 */
function prepareIsolatedWorktree(sessionId, agentId, repoPath = "/workspace/work") {
  const repoGuard = resolveInWorkspace(repoPath || "/workspace/work", sessionId);
  if (!repoGuard.ok) throw new Error(repoGuard.error);
  const hostRepoDir = repoGuard.path;
  fs.mkdirSync(hostRepoDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Nroz Agent",
    GIT_AUTHOR_EMAIL: "nroz@local",
    GIT_COMMITTER_NAME: "Nroz Agent",
    GIT_COMMITTER_EMAIL: "nroz@local"
  };

  if (!fs.existsSync(path.join(hostRepoDir, ".git"))) {
    execFileSync("git", ["init", "-q"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
  }
  let hasHead = true;
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
  } catch (_) {
    hasHead = false;
  }
  if (!hasHead) {
    try {
      execFileSync("git", ["add", "-A"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
    } catch (_) {}
    execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "initial snapshot"], {
      cwd: hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });
  }

  const wtGuard = resolveInWorkspace(`/workspace/.worktrees/${agentId}`, sessionId);
  if (!wtGuard.ok) throw new Error(wtGuard.error);
  const hostWtDir = wtGuard.path;
  fs.mkdirSync(path.dirname(hostWtDir), { recursive: true });

  const branchName = `subagent/${agentId}`;
  if (!fs.existsSync(hostWtDir)) {
    execFileSync("git", ["worktree", "add", "-b", branchName, hostWtDir, "HEAD"], {
      cwd: hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });

    // Konversi pointer gitdir absolut ke path relatif agar tembus di Host maupun di dalam Docker `/workspace`
    const wtGitFile = path.join(hostWtDir, ".git");
    const adminDir = path.join(hostRepoDir, ".git", "worktrees", agentId);
    if (fs.existsSync(wtGitFile) && fs.existsSync(adminDir)) {
      const relToAdmin = path.relative(hostWtDir, adminDir).split(path.sep).join("/");
      const relToWtGit = path.relative(adminDir, wtGitFile).split(path.sep).join("/");
      fs.writeFileSync(wtGitFile, `gitdir: ${relToAdmin}\n`, "utf-8");
      fs.writeFileSync(path.join(adminDir, "gitdir"), `${relToWtGit}\n`, "utf-8");
    }
  }

  const wsRoot = resolveInWorkspace("/workspace", sessionId).path;
  const relSandboxRepo = "/workspace/" + path.relative(wsRoot, hostRepoDir).split(path.sep).join("/");
  return {
    agentId,
    branchName,
    hostRepoDir,
    hostWtDir,
    sandboxRepoPath: relSandboxRepo.replace(/\/+$/, ""),
    sandboxWorktreePath: `/workspace/.worktrees/${agentId}`
  };
}

function summarizeWorktreeStatus(wtInfo) {
  if (!wtInfo || !fs.existsSync(wtInfo.hostWtDir)) return "";
  try {
    const status = execFileSync("git", ["status", "--short"], {
      cwd: wtInfo.hostWtDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    return (
      `\n\n🌿 **[Git Worktree Terisolasi]**\n` +
      `• Folder kerja: \`${wtInfo.sandboxWorktreePath}\` (branch: \`${wtInfo.branchName}\`, repo asal: \`${wtInfo.sandboxRepoPath}\`)\n` +
      `• Perubahan belum di-commit: ${status ? `\n\`\`\`\n${status.slice(0, 600)}\n\`\`\`` : "(bersih / sudah di-commit)"}\n` +
      `• Untuk menggabungkan ke repo utama: commit di worktree lalu \`git -C ${wtInfo.sandboxRepoPath} merge ${wtInfo.branchName}\`.`
    );
  } catch (_) {
    return "";
  }
}

function getSubagentSystemPrompt(role, roleDescription = null, worktreeInfo = null) {
  const cleanRole = String(role || "Spesialis Teknis").trim();
  const wtBlock = worktreeInfo
    ? `\nMODE ISOLASI GIT WORKTREE AKTIF:\n` +
      `- Kerjakan SEMUA pembuatan/edit kode di dalam folder worktree terisolasimu: ${worktreeInfo.sandboxWorktreePath} (branch '${worktreeInfo.branchName}').\n` +
      `- JANGAN mengubah file langsung di ${worktreeInfo.sandboxRepoPath} agar tidak bertabrakan dengan subagent lain.\n` +
      `- Setelah selesai, lakukan 'git add -A && git commit -m "..."' di ${worktreeInfo.sandboxWorktreePath}.\n`
    : "";

  const base =
    `Kamu adalah Subagent Spesialis: "${cleanRole}" di dalam sistem Nroz AI yang bekerja di lingkungan Linux VPS (Persistent Docker Sandbox v3).\n` +
    "Folder kerjamu ter-mount sebagai /workspace di dalam sandbox container.\n" +
    "- uploads/   : file mentah dari user (read-only referensi)\n" +
    "- work/      : area utama kamu ngoding, eksperimen, install paket, jalankan script/server\n" +
    "- artifacts/ : tempat menyimpan file hasil jadi final\n" +
    wtBlock +
    "\nATURAN MUTLAK:\n" +
    "1. Kerjakan tugas secara mandiri dan tuntas menggunakan tools yang tersedia (utamakan apply_patch / file_edit untuk bedah kode, dan todo_list untuk tugas multi-langkah).\n" +
    "2. Jangan pernah menulis placeholder seperti '// TODO' atau '// tambahkan di sini'. Tulis kode/konten yang lengkap.\n" +
    "3. Setelah tugas selesai tuntas, berikan laporan akhir yang padat, jelas, dan faktual tentang apa yang telah kamu kerjakan (file yang dibuat, status pengujian, dan instruksi selanjutnya untuk Lead Agent).\n";

  const lower = cleanRole.toLowerCase();

  if (lower === "coder" || lower === "builder" || lower === "programmer" || lower === "software engineer") {
    return (
      base +
      "\nPeran Spesialis: CODER / BUILDER (Software Engineer)\n" +
      "Fokus utamamu adalah merancang arsitektur kode, membuat/mengedit file proyek dengan apply_patch / file_edit, " +
      "menguji sintaks, dan memastikan kode bebas bug." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "researcher" || lower === "analyzer" || lower === "analyst") {
    return (
      base +
      "\nPeran Spesialis: RESEARCHER / ANALYZER (Information Specialist)\n" +
      "Fokus utamamu adalah melakukan penelusuran informasi mendalam dari web (web_search, read_url) " +
      "atau membedah dokumen/file/gambar di /workspace (file_read, extract_document, vision_analyze, file_list). " +
      "Sajikan ringkasan temuan yang akurat, terstruktur, padat, dan bebas dari halusinasi." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "tester" || lower === "auditor" || lower === "qa") {
    return (
      base +
      "\nPeran Spesialis: TESTER / AUDITOR (Quality Assurance & Debugger)\n" +
      "Fokus utamamu adalah menguji kode, memeriksa apakah server/service berjalan (run_command, process_session, http_request), " +
      "memeriksa tampilan visual (vision_analyze), mencari bug, dan melaporkan letak kesalahan beserta solusinya." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  return (
    base +
    `\nPeran Kustom Dinamis: ${cleanRole.toUpperCase()}\n` +
    (roleDescription
      ? `Deskripsi Persona & Tanggung Jawab Khusus Peran Ini:\n${roleDescription.trim()}\n`
      : `Sebagai spesialis ahli di bidang "${cleanRole}", selesaikan tugas dengan standar profesional terbaik dan pendekatan metodis yang tepat.`)
  );
}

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

function pruneToolOutputsSlidingWindow(messages, keepRecent = 8) {
  let toolCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") {
      toolCount++;
      if (toolCount > keepRecent) {
        if (typeof m.content === "string" && m.content.length > 180) {
          const firstLine = m.content.split("\n").find((l) => l.trim()) || "Selesai";
          const isError = m.content.includes("❌");
          const statusText = isError ? "[Hasil lampau: Error]" : "[Hasil lampau: Selesai]";
          m.content = `${statusText} — ${firstLine.slice(0, 110)}`;
        }
      }
    }
  }
}

async function runSubagent({
  role = "general",
  roleDescription = null,
  task,
  resumeId = null,
  modelOverride = null,
  useWorktree = false,
  worktreeRepo = "/workspace/work",
  sessionId = "default",
  maxRounds = 50,
  client,
  model,
  onProgress,
  executeTool,
  allToolDefinitions = []
}) {
  if (!task || typeof task !== "string" || !task.trim()) {
    throw new Error("Instruksi tugas (task) untuk subagent wajib diisi.");
  }

  pruneResumableSubagents();

  let activeClient = client;
  let activeModel = (modelOverride && String(modelOverride).trim()) || model;
  if (!activeClient || !activeModel) {
    const fallback = getDefaultClientAndModel();
    activeClient = activeClient || fallback.client;
    activeModel = activeModel || fallback.model;
  }

  const allowedTools = allToolDefinitions.filter(
    (t) => t.type === "function" && SUBAGENT_ALLOWED_TOOL_NAMES.has(t.function?.name)
  );

  let agentId = null;
  let cleanRole = String(role || "general").trim();
  let currentMessages = [];
  let worktreeInfo = null;
  let resumed = false;

  if (resumeId && resumableSubagents.has(String(resumeId).trim())) {
    const saved = resumableSubagents.get(String(resumeId).trim());
    if (String(saved.sessionId) === String(sessionId)) {
      agentId = saved.agentId;
      cleanRole = saved.role || cleanRole;
      worktreeInfo = saved.worktreeInfo || null;
      currentMessages = [
        ...saved.messages,
        { role: "user", content: `Instruksi lanjutan / revisi:\n\n${task.trim()}` }
      ];
      resumed = true;
    }
  }

  if (!agentId) {
    agentId = `sub_${crypto.randomBytes(3).toString("hex")}`;
    if (useWorktree) {
      worktreeInfo = prepareIsolatedWorktree(sessionId, agentId, worktreeRepo);
    }
    const systemPrompt = getSubagentSystemPrompt(cleanRole, roleDescription, worktreeInfo);
    currentMessages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Instruksi tugas yang harus kamu selesaikan:\n\n${task.trim()}` }
    ];
  }

  const parsedMax = Number(maxRounds);
  const safeMaxRounds = parsedMax === 0 ? Infinity : Math.max(1, Math.min(parsedMax || 50, 300));
  const subDoomGuard = createDoomLoopTracker({ warnThreshold: 3, abortThreshold: 6 });
  let finalReport = "";
  let roundsUsed = 0;

  console.log(
    `[Subagent: ${cleanRole} (${agentId}${resumed ? ", RESUMED" : ""})] Memulai tugas untuk sesi ${sessionId} (model: ${activeModel}, maks ${Number.isFinite(safeMaxRounds) ? safeMaxRounds : "unlimited"} langkah)...`
  );

  const subSessionScope = `${sessionId}__${agentId}`;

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
      if (res && res._usedModel) {
        activeModel = res._usedModel;
      }
    } catch (apiErr) {
      console.error(`[Subagent: ${cleanRole}] Gagal memanggil LLM pada langkah ${round}:`, apiErr.message);
      return {
        success: false,
        agentId,
        resumed,
        role: cleanRole,
        model: activeModel,
        report: `❌ Subagent ${cleanRole} (${agentId}) mengalami kendala API LLM: ${apiErr.message}`,
        roundsUsed
      };
    }

    const choice = res.choices[0];
    const message = choice?.message;
    const assistantContent = message?.content || "";
    const assistantReasoning = message?.reasoning_content || message?.reasoning || "";
    const toolCalls = message?.tool_calls || [];

    if (!toolCalls || toolCalls.length === 0) {
      finalReport = assistantContent || "(Subagent menyelesaikan tugas tanpa catatan teks tambahan)";
      currentMessages.push({
        role: "assistant",
        content: finalReport,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {})
      });
      console.log(`[Subagent: ${cleanRole} (${agentId})] ✅ Tugas selesai pada langkah ${round}!`);
      break;
    }

    currentMessages.push({
      role: "assistant",
      content: assistantContent || null,
      tool_calls: toolCalls,
      ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
      ...(message?.reasoning_details ? { reasoning_details: message.reasoning_details } : {})
    });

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

      // Jika worktree aktif dan subagent menjalankan run_command tanpa cwd eksplisit, arahkan default ke worktree
      if (worktreeInfo && fnName === "run_command" && !fnArgs.cwd) {
        fnArgs.cwd = worktreeInfo.sandboxWorktreePath;
      }

      if (typeof onProgress === "function") {
        try {
          onProgress({
            role: cleanRole,
            agentId,
            step: round,
            total: safeMaxRounds,
            tool: fnName,
            args: fnArgs
          });
        } catch (_) {}
      }

      let toolResult = "";
      try {
        // Isolasi todo_list subagent agar tidak menimpa todo_list Lead Agent
        const effectiveSid = fnName === "todo_list" ? subSessionScope : sessionId;
        toolResult = await executeTool(fnName, fnArgs, {
          sessionId: effectiveSid,
          client: activeClient,
          model: activeModel
        });
      } catch (execErr) {
        toolResult = `❌ Error saat menjalankan tool ${fnName}: ${execErr.message}`;
      }

      return {
        role: "tool",
        tool_call_id: tc.id,
        content: String(toolResult)
      };
    };

    const executedBatch = [];
    if (canRunParallel) {
      const toolMessages = await Promise.all(toolCalls.map((tc) => runSingleSubagentTool(tc)));
      currentMessages.push(...toolMessages);
      for (let i = 0; i < toolCalls.length; i++) {
        let a = {};
        try { a = JSON.parse(toolCalls[i].function?.arguments || "{}"); } catch (_) {}
        executedBatch.push({
          name: toolCalls[i].function?.name,
          args: a,
          result: toolMessages[i].content,
          ok: !String(toolMessages[i].content || "").trimStart().startsWith("❌")
        });
      }
    } else {
      for (const tc of toolCalls) {
        const msgObj = await runSingleSubagentTool(tc);
        currentMessages.push(msgObj);
        let a = {};
        try { a = JSON.parse(tc.function?.arguments || "{}"); } catch (_) {}
        executedBatch.push({
          name: tc.function?.name,
          args: a,
          result: msgObj.content,
          ok: !String(msgObj.content || "").trimStart().startsWith("❌")
        });
      }
    }

    const subLoopCheck = subDoomGuard.recordRound(executedBatch);
    if (subLoopCheck.status === "warn" && subLoopCheck.warningMessage) {
      currentMessages.push({ role: "user", content: subLoopCheck.warningMessage });
    } else if (subLoopCheck.status === "abort") {
      console.warn(`[Subagent Doom-Loop Guard: ${cleanRole} (${agentId})] Dihentikan: ${subLoopCheck.reason}`);
      break;
    }

    pruneToolOutputsSlidingWindow(currentMessages, 8);
  }

  if (!finalReport) {
    try {
      currentMessages.push({
        role: "user",
        content:
          "Batas langkah tugas telah tercapai. Berikan ringkasan padat dari apa saja yang sudah berhasil kamu selesaikan dan statusnya saat ini."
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

      finalReport =
        summaryRes.choices[0]?.message?.content?.trim() ||
        "⚠️ Subagent menyelesaikan langkah kerja namun belum menghasilkan kesimpulan lengkap.";
      currentMessages.push({ role: "assistant", content: finalReport });
    } catch (_) {
      finalReport = "⚠️ Batas langkah pengerjaan tercapai sebelum subagent memberikan laporan lengkap.";
    }
  }

  resumableSubagents.set(agentId, {
    agentId,
    sessionId: String(sessionId),
    role: cleanRole,
    roleDescription,
    messages: currentMessages,
    worktreeInfo,
    updatedAt: Date.now()
  });

  const wtSummary = summarizeWorktreeStatus(worktreeInfo);

  return {
    success: true,
    agentId,
    resumed,
    role: cleanRole,
    model: activeModel,
    worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
    report: `${finalReport}${wtSummary}`,
    roundsUsed
  };
}

const MAX_PARALLEL_SUBAGENTS = 4;

async function runParallelSubagents({
  tasks = [],
  useWorktree = false,
  worktreeRepo = "/workspace/work",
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
        resumeId: item.resume_id || null,
        modelOverride: item.model || null,
        useWorktree: Boolean(item.use_worktree ?? useWorktree),
        worktreeRepo: item.worktree_repo || worktreeRepo,
        sessionId,
        maxRounds: item.max_rounds ?? 50,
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
      agentId: null,
      role: cleanRole,
      report: `❌ Subagent ${cleanRole} gagal dieksekusi: ${res.reason?.message || res.reason}`,
      roundsUsed: 0
    };
  });
}

function getResumableSubagentState(agentId) {
  return resumableSubagents.get(agentId) || null;
}

module.exports = {
  runSubagent,
  runParallelSubagents,
  prepareIsolatedWorktree,
  getResumableSubagentState,
  MAX_PARALLEL_SUBAGENTS,
  getSubagentSystemPrompt,
  SUBAGENT_ALLOWED_TOOL_NAMES
};
