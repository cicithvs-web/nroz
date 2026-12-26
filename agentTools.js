/**
 * agentTools.js — Pintu masuk tool-calling untuk Nroz Telegram AI Agent (Hermes Superpowers Edition)
 *
 * Implementasi tiap tool ada di folder tools/:
 *   tools/definitions.js       skema tool (format OpenAI function-calling)
 *   tools/shell.js             run_command (+ Spillover Guard), check_command_output, wait_command_output, run_code
 *   tools/processSession.js    process_session (Interactive PTY + awaiting prompt detector + send_stdin)
 *   tools/codeRpc.js           execute_code_rpc (Programmatic Tool Calling JS/Python multi-tool RPC 1 ronde)
 *   tools/web.js               web_search, Smart Markdown read_url (+ SPA rescue), http_request
 *   tools/files.js             file_read/write/edit/list, apply_patch V4A, code_search, workspace_undo, send_photo, send_file
 *   tools/visionDoc.js         vision_analyze (QA gambar/PDF lokal), extract_document (PDF/DOCX/XLSX/PPTX/CSV)
 *   tools/telegramActions.js   tts_speak (Voice Note Opus Telegram), react_message (emoji reaction native)
 *   tools/skillsHub.js         skills_hub (search, security guard audit, & install SKILL.md GitHub)
 *   tools/toolSearch.js        tool_search (pencarian katalog tool & on-demand lazy MCP loader)
 *   tools/media.js             media_download, render_remotion_video, start_web_preview
 *   tools/scheduling.js        create_reminder, create_watchdog, schedule_agent_task
 *   tools/memory.js            memory, record_decision, forget_decision, update_project_context, search_raw_memory
 *   tools/skills.js            read_skill, save_skill
 *   tools/knowledge.js         search_knowledge, save_knowledge (RAG semantik, bot/knowledge.js)
 *   tools/ask.js               ask_user (bertanya ke user dengan tombol + live desktop)
 *   tools/computer.js          computer_use (Unified In-Sandbox Virtual Desktop GUI)
 *   tools/todo.js              todo_list
 *   tools/videoRef.js          analyze_video_reference
 *   tools/system.js            system_info
 *   tools/describe.js          ringkasan satu baris tiap tool call untuk draft progres
 */

const mcpManager = require("./mcpManager.js");
const {
  runSubagent,
  spawnBackgroundSubagent,
  runParallelSubagents,
  toolManageWorktree,
  toolListAgents,
  toolSendMessage,
  toolWaitAgent,
  toolInterruptAgent
} = require("./subagentManager.js");
const {
  TOOL_DEFINITIONS,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS,
  getActiveBuiltinToolDefinitions,
  autoActivateDeferredToolsForText
} = require("./tools/definitions");
const { describeToolCall } = require("./tools/describe");
const shell = require("./tools/shell");
const processSession = require("./tools/processSession");
const codeRpc = require("./tools/codeRpc");
const web = require("./tools/web");
const files = require("./tools/files");
const codeIntel = require("./tools/codeIntel");
const visionDoc = require("./tools/visionDoc");
const telegramActions = require("./tools/telegramActions");
const skillsHub = require("./tools/skillsHub");
const toolSearch = require("./tools/toolSearch");
const media = require("./tools/media");
const scheduling = require("./tools/scheduling");
const memory = require("./tools/memory");
const skills = require("./tools/skills");
const system = require("./tools/system");
const knowledge = require("./tools/knowledge");
const ask = require("./tools/ask");
const videoRef = require("./tools/videoRef");
const computer = require("./tools/computer");
const todo = require("./tools/todo");
const ctx = require("./bot/context");
const { runPreToolUseHooks, runPostToolUseHooks } = require("./lib/toolHooks");
const { redactSecrets } = require("./lib/secretRedactor");
const { toolSwarmPost, toolSwarmRead } = require("./lib/swarmBoard");

/**
 * Tool: delegate_task (DeepSeek Harness `dsh-subagent` + Async Background + Verify Gate + Live Swarm Bus + Git Worktree Isolation)
 */
async function toolDelegateTask({
  role,
  role_description,
  task,
  background,
  verify_command,
  verify_cwd,
  resume_id,
  model_override,
  use_worktree,
  worktree_repo,
  max_rounds,
  sessionId,
  chatId,
  threadId,
  bot,
  client,
  model,
  shouldAbort,
  onSubagentProgress
}) {
  if (!task) return "❌ Parameter 'task' (instruksi tugas) wajib diisi.";
  const safeRole = role || "general";
  const sid = sessionId || "default";
  const act = autoActivateDeferredToolsForText(sid, `${safeRole} ${role_description || ""} ${task}`);
  if (act.mcpServers.length > 0 && typeof mcpManager.activateMcpServerForSession === "function") {
    for (const s of act.mcpServers) mcpManager.activateMcpServerForSession(sid, s);
  }
  const commonOpts = {
    role: safeRole,
    roleDescription: role_description,
    task,
    verifyCommand: verify_command || null,
    verifyCwd: verify_cwd || null,
    resumeId: resume_id || null,
    modelOverride: model_override || null,
    useWorktree: Boolean(use_worktree),
    worktreeRepo: worktree_repo || "/workspace/work",
    sessionId: sid,
    chatId,
    threadId,
    bot,
    maxRounds: max_rounds,
    client,
    model,
    shouldAbort,
    onProgress: onSubagentProgress,
    executeTool,
    allToolDefinitions: getAllToolDefinitions(sid)
  };
  try {
    if (background) {
      const started = spawnBackgroundSubagent(commonOpts);
      if (!started.ok) {
        return `❌ ${started.error}`;
      }
      const capLabel = Number.isFinite(started.maxActive) ? String(started.maxActive) : "unlimited";
      return (
        `🚀 Subagent **${started.role.toUpperCase()}** diluncurkan di background [ID: \`${started.agentId}\`${started.resumed ? " · dilanjutkan" : ""}] ` +
        `(slot aktif: ${started.activeCount}/${capLabel}).\n` +
        `Gunakan \`list_agents\` untuk memantau, \`send_message\` untuk mengirim arahan mid-turn, \`wait_agent\` untuk menunggu hasil, atau \`interrupt_agent\` untuk menghentikan.`
      );
    }

    const res = await runSubagent(commonOpts);
    if (res.code === "ACTIVATION_LIMIT_REACHED") {
      return res.report;
    }

    const resumeTag = res.agentId ? ` [ID: ${res.agentId}${res.resumed ? " · dilanjutkan" : " · bisa dilanjutkan via resume_id"}]` : "";
    return (
      `🤖 [Laporan Subagent: ${res.role.toUpperCase()}]${resumeTag} (selesai dalam ${res.roundsUsed} langkah):\n\n` +
      `${res.report}`
    );
  } catch (err) {
    return `❌ Gagal menjalankan subagent ${safeRole}: ${err.message}`;
  }
}

/**
 * Tool: delegate_parallel_tasks (Parallel Swarm v3 + Async Background + Live Swarm Bus + Verify Gate + Git Worktrees)
 */
async function toolDelegateParallelTasks({
  tasks,
  background,
  use_worktree,
  worktree_repo,
  verify_command,
  sessionId,
  chatId,
  threadId,
  bot,
  client,
  model,
  shouldAbort,
  onSubagentProgress
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return "❌ Parameter 'tasks' wajib berupa array berisi minimal 1 objek { role, task }.";
  }
  const sid = sessionId || "default";
  const combinedTaskText = tasks.map((t) => `${t?.role || ""} ${t?.role_description || ""} ${t?.task || ""}`).join("\n");
  const act = autoActivateDeferredToolsForText(sid, combinedTaskText);
  if (act.mcpServers.length > 0 && typeof mcpManager.activateMcpServerForSession === "function") {
    for (const s of act.mcpServers) mcpManager.activateMcpServerForSession(sid, s);
  }
  try {
    const results = await runParallelSubagents({
      tasks,
      background: Boolean(background),
      useWorktree: Boolean(use_worktree),
      worktreeRepo: worktree_repo || "/workspace/work",
      verifyCommand: verify_command || null,
      sessionId: sid,
      chatId,
      threadId,
      bot,
      client,
      model,
      shouldAbort,
      onProgress: onSubagentProgress,
      executeTool,
      allToolDefinitions: getAllToolDefinitions(sid)
    });

    if (background) {
      const rows = results.map((r, idx) =>
        r.ok
          ? `• 🟢 **#${idx + 1} ${String(r.role || "general").toUpperCase()}** — ID: \`${r.agentId}\``
          : `• ❌ **#${idx + 1}** gagal diluncurkan: ${r.error}`
      );
      const lastOk = [...results].reverse().find((r) => r.ok);
      const capInfo = lastOk
        ? ` (slot aktif: ${lastOk.activeCount}/${Number.isFinite(lastOk.maxActive) ? lastOk.maxActive : "unlimited"})`
        : "";
      return (
        `🚀 **[Swarm Background Diluncurkan: ${results.filter((r) => r.ok).length}/${results.length} Subagent]**${capInfo}\n\n` +
        `${rows.join("\n")}\n\n` +
        `Gunakan \`wait_agent\` (\`mode: "any"\` atau \`"all"\`), \`list_agents\`, \`send_message\`, atau \`interrupt_agent\` untuk mengendalikannya.`
      );
    }

    const blocks = results.map((res, idx) => {
      const icon = res.success !== false ? "🤖" : "⚠️";
      const idTag = res.agentId ? ` [ID: ${res.agentId}]` : "";
      return (
        `${icon} **[Subagent #${idx + 1}: ${String(res.role || "general").toUpperCase()}]**${idTag} (${res.roundsUsed} langkah):\n` +
        `${res.report}`
      );
    });

    return (
      `⚡ **[Laporan Swarm Paralel: ${results.length} Subagent Selesai]**\n\n` +
      blocks.join("\n\n---\n\n")
    );
  } catch (err) {
    return `❌ Gagal menjalankan swarm subagent paralel: ${err.message}`;
  }
}

const TOOL_HANDLERS = {
  // --- DeepSeek Harness (`dsh`) Core Coding & Execution Tools ---
  read: files.toolRead,
  write: files.toolWrite,
  edit: files.toolEdit,
  glob: files.toolGlob,
  grep: files.toolGrep,
  bash: shell.toolBash,
  job_output: shell.toolJobOutput,
  job_list: shell.toolJobList,
  job_kill: shell.toolJobKill,
  lsp: codeIntel.toolCodeIntel,
  todo_write: todo.toolTodoList,

  // --- Backward-Compatible & Specialist Tool Handlers ---
  run_command: shell.toolRunCommand,
  check_command_output: shell.toolCheckCommandOutput,
  wait_command_output: shell.toolWaitCommandOutput,
  process_session: processSession.toolProcessSession,
  run_code: shell.toolRunCode,
  execute_code_rpc: (args) => codeRpc.toolExecuteCodeRpc({ ...args, _executeTool: executeTool }),
  web_search: web.toolWebSearch,
  read_url: web.toolReadUrl,
  system_info: system.toolSystemInfo,
  file_read: files.toolFileRead,
  file_write: files.toolFileWrite,
  file_edit: files.toolFileEdit,
  apply_patch: files.toolApplyPatch,
  file_list: files.toolFileList,
  code_search: files.toolCodeSearch,
  code_intel: codeIntel.toolCodeIntel,
  workspace_undo: files.toolWorkspaceUndo,
  todo_list: todo.toolTodoList,
  vision_analyze: visionDoc.toolVisionAnalyze,
  extract_document: visionDoc.toolExtractDocument,
  tts_speak: telegramActions.toolTtsSpeak,
  react_message: telegramActions.toolReactMessage,
  skills_hub: skillsHub.toolSkillsHub,
  tool_search: toolSearch.toolSearchCatalog,
  http_request: web.toolHttpRequest,
  start_web_preview: media.toolStartWebPreview,
  create_reminder: scheduling.toolCreateReminder,
  create_watchdog: scheduling.toolCreateWatchdog,
  schedule_agent_task: scheduling.toolScheduleAgentTask,
  list_tasks: scheduling.toolListTasks,
  cancel_task: scheduling.toolCancelTask,
  search_knowledge: knowledge.toolSearchKnowledge,
  save_knowledge: knowledge.toolSaveKnowledge,
  ask_user: ask.toolAskUser,
  computer_use: computer.toolComputerUse,
  analyze_video_reference: videoRef.toolAnalyzeVideoReference,
  media_download: media.toolMediaDownload,
  render_remotion_video: media.toolRenderRemotionVideo,
  memory: memory.toolMemory,
  record_decision: memory.toolRecordDecision,
  forget_decision: memory.toolForgetDecision,
  update_project_context: memory.toolUpdateProjectContext,
  search_raw_memory: memory.toolSearchRawMemory,
  delegate_task: toolDelegateTask,
  delegate_parallel_tasks: toolDelegateParallelTasks,
  list_agents: toolListAgents,
  send_message: (args) =>
    toolSendMessage({
      ...args,
      _executeTool: executeTool,
      _allToolDefinitions: getAllToolDefinitions(args.sessionId || "default")
    }),
  wait_agent: toolWaitAgent,
  interrupt_agent: toolInterruptAgent,
  manage_worktree: toolManageWorktree,
  swarm_post: toolSwarmPost,
  swarm_read: toolSwarmRead,
  send_photo: files.toolSendPhoto,
  send_file: files.toolSendFile,
  read_skill: skills.toolReadSkill,
  save_skill: skills.toolSaveSkill
};

function getAllToolDefinitions(sessionId = null) {
  return [...getActiveBuiltinToolDefinitions(sessionId), ...mcpManager.getMcpToolDefinitions(sessionId)];
}

const CONTEXT_KEYS = [
  "sessionId",
  "chatId",
  "threadId",
  "messageId",
  "client",
  "model",
  "bot",
  "subagentId",
  "subagentRole",
  "swarmId",
  "shouldAbort",
  "onMediaSent",
  "onSubagentProgress"
];

async function executeTool(name, args, context = {}) {
  try {
    const rawUserArgs = typeof args === "object" && args !== null ? { ...args } : {};
    for (const key of CONTEXT_KEYS) {
      delete rawUserArgs[key];
    }

    const hookCtx = {
      ...context,
      _hasBot: Boolean(context?.bot || ctx.bot)
    };
    const pre = await runPreToolUseHooks({
      toolName: name,
      args: rawUserArgs,
      context: hookCtx,
      askUserFn: context?._askUserFn || ask.toolAskUser
    });
    if (!pre.allowed) {
      return pre.blockedMessage || `⛔ Eksekusi tool '${name}' diblokir oleh kebijakan PreToolUse.`;
    }
    const vettedArgs = pre.args || rawUserArgs;

    if (mcpManager.hasMcpTool(name)) {
      const mcpOut = await mcpManager.callMcpTool(name, vettedArgs, context);
      const hookedMcp = await runPostToolUseHooks({
        toolName: name,
        args: vettedArgs,
        result: mcpOut,
        context: hookCtx
      });
      return redactSecrets(hookedMcp);
    }

    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      return `❌ Tool '${name}' tidak ditemukan. Tool yang tersedia: ${Object.keys(TOOL_HANDLERS).join(", ")}`;
    }

    const safeArgs = { ...vettedArgs };
    for (const key of CONTEXT_KEYS) {
      delete safeArgs[key];
      if (context && context[key] !== undefined) safeArgs[key] = context[key];
    }

    const result = await handler(safeArgs);
    const strResult = typeof result === "string" ? result : String(result);
    const postOut = await runPostToolUseHooks({
      toolName: name,
      args: vettedArgs,
      result: strResult,
      context: hookCtx
    });
    return redactSecrets(postOut);
  } catch (err) {
    return redactSecrets(`❌ Error tak terduga saat menjalankan tool '${name}': ${err.message}`);
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS,
  getAllToolDefinitions,
  executeTool,
  describeToolCall
};
