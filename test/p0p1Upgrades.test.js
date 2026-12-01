const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

const { pruneToolOutputsBatchCacheSafe } = require("../lib/toolOutputPruner");
const {
  WORKSPACE_BASE,
  discoverRepoInstructions,
  getInjectedMemoryContext,
  invalidateMemorySnapshot
} = require("../workspaceMemoryManager");
const {
  runSubagent,
  prepareIsolatedWorktree,
  toolManageWorktree,
  listSessionWorktrees
} = require("../subagentManager");
const { resetCalibrations } = require("../bot/contextBudget");

// ---------------------------------------------------------------------------
// 1. P0-A: Cache-Safe Discrete Batch Micro-Compaction
// ---------------------------------------------------------------------------

test("P0-A: pruneToolOutputsBatchCacheSafe menjaga prefix 100% immutable antar-batch (anti cache-busting)", () => {
  const messages = [
    { role: "system", content: "SYSTEM STATIC" },
    { role: "user", content: "Audit dan perbaiki seluruh modul" }
  ];

  let batchCompactions = 0;
  let immutableRounds = 0;

  // Simulasikan 25 langkah tool berturut-turut (keepRecent=6, batchStride=10)
  for (let step = 1; step <= 25; step++) {
    const id = `call_${step}`;
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "file_read", arguments: "{}" } }]
    });
    messages.push({
      role: "tool",
      tool_call_id: id,
      content: `Hasil langkah #${step}\n` + "A".repeat(600)
    });

    const snapshotBefore = JSON.stringify(messages);
    const res = pruneToolOutputsBatchCacheSafe(messages, {
      keepRecent: 6,
      batchStride: 10,
      forceCharsThreshold: 100_000
    });
    const snapshotAfter = JSON.stringify(messages);

    if (res.pruned) {
      batchCompactions++;
      assert.equal(res.count, 10, "Harus memangkas 10 output lama sekaligus dalam 1 batch diskrit");
      assert.notEqual(snapshotAfter, snapshotBefore);
    } else {
      immutableRounds++;
      assert.equal(snapshotAfter, snapshotBefore, `Ronde ke-${step} tidak boleh memutasi prefix sama sekali`);
    }
  }

  // Dari 25 langkah: hanya 1x batch compaction (pada langkah ke-16), 24 langkah lainnya 100% cache-hit!
  assert.equal(batchCompactions, 1);
  assert.equal(immutableRounds, 24);

  // Pastikan forceCharsThreshold tetap memicu pemangkasan darurat untuk output raksasa
  messages.push({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "huge_1", type: "function", function: { name: "run_command", arguments: "{}" } }]
  });
  messages.push({
    role: "tool",
    tool_call_id: "huge_1",
    content: "Log raksasa\n" + "X".repeat(45_000)
  });
  for (let k = 0; k < 6; k++) {
    const cid = `tail_${k}`;
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: cid, type: "function", function: { name: "file_list", arguments: "{}" } }]
    });
    messages.push({ role: "tool", tool_call_id: cid, content: "ok" });
  }
  const emergency = pruneToolOutputsBatchCacheSafe(messages, {
    keepRecent: 6,
    batchStride: 10,
    forceCharsThreshold: 36_000
  });
  assert.equal(emergency.pruned, true, "Output raksasa wajib memicu batch prune darurat");
});

// ---------------------------------------------------------------------------
// 2. P1-A: Auto-Discovery AGENTS.md / CLAUDE.md + Proteksi Symlink Keluar Workspace
// ---------------------------------------------------------------------------

test("P1-A: discoverRepoInstructions memuat AGENTS.md & CLAUDE.md secara hierarkis dan menolak symlink jahat", () => {
  const sid = `test_reporules_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-secret-"));
  const secretFile = path.join(outsideTmp, "secret.env");
  fs.writeFileSync(secretFile, "SUPER_SECRET_HOST_KEY=12345\n");

  try {
    const appDir = path.join(ws, "work", "webapp");
    const rulesDir = path.join(appDir, ".claude", "rules");
    fs.mkdirSync(rulesDir, { recursive: true });

    fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Global Workspace Rule\nSelalu gunakan TypeScript strict.\n");
    fs.writeFileSync(path.join(appDir, "CLAUDE.md"), "# Webapp Rule\nGunakan Vitest untuk unit test, bukan Jest.\n");
    fs.writeFileSync(path.join(rulesDir, "style.md"), "Gunakan indentasi 2 spasi dan single-quote.\n");

    // Symlink jahat di dalam repo yang menunjuk ke luar workspace
    fs.symlinkSync(secretFile, path.join(appDir, "AGENTS.override.md"));

    const discovered = discoverRepoInstructions(sid);
    assert.match(discovered, /\/workspace\/AGENTS\.md/);
    assert.match(discovered, /TypeScript strict/);
    assert.match(discovered, /\/workspace\/work\/webapp\/CLAUDE\.md/);
    assert.match(discovered, /Gunakan Vitest/);
    assert.match(discovered, /\/workspace\/work\/webapp\/\.claude\/rules\/style\.md/);
    assert.doesNotMatch(discovered, /SUPER_SECRET_HOST_KEY/, "Symlink ke luar workspace WAJIB diblokir!");

    invalidateMemorySnapshot(sid);
    const memCtx = getInjectedMemoryContext(sid, { useFrozenSnapshot: true });
    assert.match(memCtx, /Instruksi Repositori Proyek \(AGENTS\.md \/ CLAUDE\.md\)/);
    assert.match(memCtx, /Gunakan Vitest/);
  } finally {
    invalidateMemorySnapshot(sid);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outsideTmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. P1-B: Subagent Context Compression, Repo Rules, Cancellation, & manage_worktree
// ---------------------------------------------------------------------------

test("P1-B: Subagent memuat AGENTS.md, melakukan Mid-Turn Compression berbasis token, dan patuh sinyal shouldAbort", async () => {
  const sid = `test_sub_p1_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  resetCalibrations();

  try {
    fs.mkdirSync(path.join(ws, "work"), { recursive: true });
    fs.writeFileSync(path.join(ws, "work", "AGENTS.md"), "ATURAN_REPO_KHUSUS: Wajib pakai pnpm, dilarang npm.\n");

    const seenPayloads = [];
    let callIdx = 0;
    const mockClient = {
      chat: {
        completions: {
          create: async (payload) => {
            // Panggilan peringkas Mid-Turn Compression tidak menyertakan tools
            if (!payload.tools) {
              return { choices: [{ message: { content: "Ringkasan subagent: langkah 1-6 sudah memeriksa modul inti." } }] };
            }
            seenPayloads.push(JSON.parse(JSON.stringify(payload.messages)));
            callIdx++;
            if (callIdx <= 10) {
              return {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: `sub_tc_${callIdx}`,
                          type: "function",
                          function: { name: "file_read", arguments: JSON.stringify({ path: `f${callIdx}.js` }) }
                        }
                      ]
                    }
                  }
                ],
                // Simulasikan prompt_tokens melewati 70% dari model 32k (= 22.400 token) pada langkah ke-8
                usage: { prompt_tokens: 16_000 + callIdx * 1000, completion_tokens: 20 }
              };
            }
            return {
              choices: [{ message: { role: "assistant", content: "Subagent merampungkan seluruh audit." } }],
              usage: { prompt_tokens: 18_000, completion_tokens: 30 }
            };
          }
        }
      }
    };

    const res = await runSubagent({
      role: "coder",
      task: "Audit seluruh modul backend",
      sessionId: sid,
      client: mockClient,
      model: "fake-submodel-32k",
      executeTool: async (_name, args) => `Isi file ${args.path}\n` + "k".repeat(1200),
      allToolDefinitions: [{ type: "function", function: { name: "file_read", parameters: {} } }]
    });

    assert.equal(res.success, true);
    assert.match(seenPayloads[0][1].content, /ATURAN_REPO_KHUSUS: Wajib pakai pnpm/, "Subagent wajib menerima AGENTS.md proyek");
    const sawCompressed = seenPayloads.some((msgs) =>
      msgs.some((m) => String(m.content || "").includes("KOMPRESI KONTEKS TENGAH-GILIRAN"))
    );
    assert.ok(sawCompressed, "Subagent wajib memadatkan konteks saat usage.prompt_tokens melewati ambang");

    // Uji pembatalan parent (/stop -> shouldAbort)
    const cancelledRes = await runSubagent({
      role: "coder",
      task: "Tugas yang langsung dibatalkan",
      sessionId: sid,
      client: mockClient,
      model: "fake-submodel-32k",
      shouldAbort: () => true,
      executeTool: async () => "ok",
      allToolDefinitions: []
    });
    assert.equal(cancelledRes.success, false);
    assert.equal(cancelledRes.cancelled, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("P1-B: manage_worktree mendukung list, diff, auto-commit merge + cleanup, serta proteksi konflik Git", async () => {
  const sid = `test_wt_mgr_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const repoDir = path.join(ws, "work");

  try {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "app.js"), "const version = 1;\nmodule.exports = { version };\n");

    // Buat 2 worktree paralel seperti swarm 2 coder
    const wt1 = prepareIsolatedWorktree(sid, "sub_alpha", "/workspace/work");
    const wt2 = prepareIsolatedWorktree(sid, "sub_beta", "/workspace/work");

    // Coder 1 menambah file baru & mengedit tanpa git commit manual (menguji auto_commit pada merge!)
    fs.writeFileSync(path.join(wt1.hostWtDir, "featureA.js"), "module.exports = 'Alpha Feature';\n");

    // Cek list & diff
    const listOut = await toolManageWorktree({ action: "list", sessionId: sid });
    assert.match(listOut, /sub_alpha/);
    assert.match(listOut, /sub_beta/);

    // Proteksi cleanup: menolak hapus worktree kotor tanpa force=true
    const blockedClean = await toolManageWorktree({ action: "cleanup", agent_id: "sub_alpha", sessionId: sid });
    assert.match(blockedClean, /masih memiliki perubahan/);
    assert.ok(fs.existsSync(wt1.hostWtDir));

    // Merge wt1 otomatis meng-commit file baru, menggabungkan ke /workspace/work, dan menghapus worktree sub_alpha
    const merge1 = await toolManageWorktree({ action: "merge", agent_id: "sub_alpha", sessionId: sid });
    assert.match(merge1, /berhasil digabungkan/);
    assert.ok(fs.existsSync(path.join(repoDir, "featureA.js")), "File dari worktree harus masuk ke repo utama");
    assert.ok(!fs.existsSync(wt1.hostWtDir), "Folder worktree sub_alpha harus bersih setelah merge");

    // Uji proteksi konflik: ubah baris 1 app.js secara berbeda di repo utama vs sub_beta
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local"
    };
    fs.writeFileSync(path.join(repoDir, "app.js"), "const version = 999; // main edit\nmodule.exports = { version };\n");
    execFileSync("git", ["add", "-A"], { cwd: repoDir, env: gitEnv, stdio: "pipe" });
    execFileSync("git", ["commit", "-q", "-m", "main change"], { cwd: repoDir, env: gitEnv, stdio: "pipe" });

    fs.writeFileSync(path.join(wt2.hostWtDir, "app.js"), "const version = 222; // beta conflicting edit\nmodule.exports = { version };\n");
    const conflictOut = await toolManageWorktree({ action: "merge", agent_id: "sub_beta", sessionId: sid });
    assert.match(conflictOut, /konflik Git/i);
    assert.match(conflictOut, /app\.js/);

    // Pastikan repo utama di-abort bersih (tidak tertinggal marker <<<<<<< HEAD) & worktree sub_beta masih utuh
    const mainAppContent = fs.readFileSync(path.join(repoDir, "app.js"), "utf-8");
    assert.doesNotMatch(mainAppContent, /<<<<<<</);
    assert.match(mainAppContent, /version = 999/);
    assert.ok(fs.existsSync(wt2.hostWtDir), "Worktree konflik tidak boleh terhapus");

    // Cleanup paksa worktree sisa
    const forceClean = await toolManageWorktree({ action: "cleanup", agent_id: "sub_beta", force: true, sessionId: sid });
    assert.match(forceClean, /berhasil dihapus/);
    assert.equal(listSessionWorktrees(sid).length, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. P0-B: Mid-Turn Live Steering & Kontinuitas Transkrip Kronologis
// ---------------------------------------------------------------------------

test("P0-B: Live Steering menyisipkan arahan user di tengah giliran & menjaga urutan transkrip tanpa duplikasi", async () => {
  // Gunakan stub ringan seperti agentLoopMemory.e2e.test.js pada salinan modul segar
  function stubModule(rel, exportsObj) {
    const p = require.resolve(path.join(ROOT, rel));
    const prev = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
    return () => {
      if (prev) require.cache[p] = prev;
      else delete require.cache[p];
    };
  }

  const savedRows = [];
  const modelRequests = [];
  const sid = `test_steer_${process.pid}_${Date.now()}`;
  const restores = [];

  // Hapus cache agentLoop agar membaca stub terbaru
  const agentLoopPath = require.resolve(path.join(ROOT, "bot/agentLoop.js"));
  const origAgentLoop = require.cache[agentLoopPath];
  delete require.cache[agentLoopPath];

  try {
    let stepCall = 0;
    let steerTriggerFn = null;

    const fakeStream = (resp) =>
      (async function* () {
        if (resp.content) yield { choices: [{ index: 0, delta: { content: resp.content } }] };
        for (let index = 0; index < (resp.tool_calls || []).length; index++) {
          const tc = resp.tool_calls[index];
          yield {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index, id: tc.id, function: { name: tc.name, arguments: JSON.stringify(tc.args) } }]
                }
              }
            ]
          };
        }
        yield { choices: [{ index: 0, delta: {}, finish_reason: resp.tool_calls ? "tool_calls" : "stop" }] };
      })();

    const client = {
      chat: {
        completions: {
          create: async (p) => {
            modelRequests.push(JSON.parse(JSON.stringify(p.messages)));
            stepCall++;
            if (stepCall === 1) {
              return fakeStream({
                tool_calls: [{ id: "tc_1", name: "file_write", args: { path: "server.js" } }]
              });
            }
            if (stepCall === 2) {
              return fakeStream({
                tool_calls: [{ id: "tc_2", name: "file_edit", args: { path: "server.js", port: 4500 } }]
              });
            }
            return fakeStream({ content: "Server siap di port 4500 lengkap dengan /health!" });
          }
        }
      }
    };

    const realConfig = require(path.join(ROOT, "bot/config.js"));
    restores.push(
      stubModule("bot/config.js", {
        ...realConfig,
        getClient: () => client,
        getConfig: () => ({ model: "steer-test-model" }),
        getModelChain: () => [],
        createChatCompletionWithRetry: (c, p) => c.chat.completions.create(p)
      })
    );

    const realTools = require(path.join(ROOT, "agentTools.js"));
    restores.push(
      stubModule("agentTools.js", {
        ...realTools,
        getAllToolDefinitions: () => [{ type: "function", function: { name: "file_write", parameters: {} } }],
        executeTool: async (name) => {
          if (name === "file_write" && steerTriggerFn) {
            steerTriggerFn();
            steerTriggerFn = null;
          }
          return `✅ ${name} sukses`;
        }
      })
    );

    const realSend = require(path.join(ROOT, "bot/send.js"));
    restores.push(
      stubModule("bot/send.js", {
        ...realSend,
        sendRichLongMessage: async () => ({ message_id: 501 }),
        replyText: async () => {},
        sendRichDraft: async () => true,
        stopTyping: () => {}
      })
    );

    const realDb = require(path.join(ROOT, "dbHelper.js"));
    restores.push(
      stubModule("dbHelper.js", {
        ...realDb,
        saveMemory: async (_chatId, role, content, _mid, extra = {}) => {
          savedRows.push({ role, content, transcript: extra.transcript || null });
        }
      })
    );
    restores.push(stubModule("bot/compaction.js", { triggerBackgroundCompaction: () => {} }));
    restores.push(
      stubModule("bot/knowledge.js", {
        ...require(path.join(ROOT, "bot/knowledge.js")),
        ingestChatMessage: async () => {}
      })
    );
    restores.push(stubModule("bot/fileDelivery.js", { handleGeneratedFiles: async () => {} }));

    const freshLoop = require(path.join(ROOT, "bot/agentLoop.js"));
    const { buildMessagesWithSystem } = require(path.join(ROOT, "bot/prompt.js"));
    const { expandHistoryWithTranscripts } = require(path.join(ROOT, "bot/turnTranscript.js"));

    // Giliran 1 dimulai oleh user
    savedRows.push({ role: "user", content: "Buat server Express di port 3000", transcript: null });

    // Saat tool pertama (`file_write`) berjalan, user mengirim pesan susulan via Live Steering!
    steerTriggerFn = () => {
      assert.equal(freshLoop.canSteerActiveTurn(sid), true, "Sesi aktif harus siap menerima Live Steering");
      const ok = freshLoop.steerActiveTurn(sid, {
        text: "Ganti port jadi 4500 dan tambahkan endpoint /health",
        messageId: 202,
        persistFn: async () => {
          savedRows.push({
            role: "user",
            content: "Ganti port jadi 4500 dan tambahkan endpoint /health",
            transcript: null
          });
        }
      });
      assert.equal(ok, true);
    };

    const msg = { chat: { id: -200, type: "group" }, message_id: 201 };
    const initHistory = expandHistoryWithTranscripts(savedRows, { transcriptMaxChars: 50_000 });
    await freshLoop.executeAICompletionAndReply({
      msg,
      sessionId: sid,
      messages: buildMessagesWithSystem(initHistory, sid),
      userPromptForFiles: "Buat server Express di port 3000",
      typing: null
    });

    assert.equal(freshLoop.canSteerActiveTurn(sid), false, "Setelah giliran selesai, Live Steering harus nonaktif");
    assert.equal(modelRequests.length, 3, "Harus 3 panggilan LLM: awal -> setelah steering -> final");

    // Pastikan pada panggilan LLM ke-2, model langsung menerima arahan susulan user setelah hasil tool tc_1!
    const req2 = modelRequests[1];
    const lastInReq2 = req2[req2.length - 1];
    assert.equal(lastInReq2.role, "user");
    assert.match(lastInReq2.content, /Ganti port jadi 4500/);

    // Pastikan urutan di DB: user(1) -> user(steered 2) -> assistant(final + transcript)
    assert.equal(savedRows.length, 3);
    assert.equal(savedRows[0].role, "user");
    assert.equal(savedRows[1].role, "user");
    assert.equal(savedRows[2].role, "assistant");
    assert.ok(savedRows[2].transcript);

    // Uji ekspansi riwayat untuk Giliran berikutnya:
    // 1) Saat transcript aktif: pesan steered TIDAK menduplikasi diri di depan tc_1, melainkan tepat berada di tengah antara tc_1 dan tc_2!
    const expandedWithTranscript = expandHistoryWithTranscripts(savedRows, { transcriptMaxChars: 50_000 });
    const rolesOrder = expandedWithTranscript.map((m) =>
      m.role === "assistant" && m.tool_calls ? "assistant:tc" : m.role
    );
    assert.deepEqual(rolesOrder, [
      "user",         // "Buat server Express di port 3000"
      "assistant:tc", // tc_1 (file_write)
      "tool",         // hasil tc_1
      "user",         // Steered: "Ganti port jadi 4500..." (tepat kronologis!)
      "assistant:tc", // tc_2 (file_edit)
      "tool",         // hasil tc_2
      "assistant"     // Jawaban final
    ]);

    // 2) Saat transcript dimatikan (transcriptMaxChars = 0): kedua pesan user tetap utuh, tidak ada yang hilang!
    const expandedNoTranscript = expandHistoryWithTranscripts(savedRows, { transcriptMaxChars: 0 });
    assert.equal(expandedNoTranscript.length, 3);
    assert.match(expandedNoTranscript[1].content, /Ganti port jadi 4500/);
  } finally {
    delete require.cache[agentLoopPath];
    if (origAgentLoop) require.cache[agentLoopPath] = origAgentLoop;
    for (const r of restores.reverse()) r();
    invalidateMemorySnapshot(sid);
    fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
  }
});
