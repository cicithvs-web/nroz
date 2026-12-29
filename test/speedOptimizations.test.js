const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  SANDBOX_VERIFY_TTL_MS,
  isContainerGoneError,
  invalidateSandboxCache
} = require("../sandboxManager");
const { WORKSPACE_BASE } = require("../workspaceMemoryManager");

test("Speed #2: sandboxManager TTL cache & deteksi isContainerGoneError untuk auto-recovery", () => {
  assert.equal(SANDBOX_VERIFY_TTL_MS, 300_000);
  assert.equal(isContainerGoneError({ stderr: "Error response from daemon: No such container: nroz-sandbox-123" }), true);
  assert.equal(isContainerGoneError({ stderr: "Error response from daemon: Container abc is not running" }), true);
  assert.equal(isContainerGoneError({ message: "cannot exec in a stopped state" }), true);
  assert.equal(isContainerGoneError({ stderr: "syntax error near unexpected token", message: "exit code 2" }), false);
  // Pastikan invalidateSandboxCache aman dipanggil untuk sesi apa pun
  assert.doesNotThrow(() => invalidateSandboxCache("non_existent_session_test"));
});

test("Speed #1: Non-blocking coalesced pushRichDraft tidak menahan eksekusi tool meski HTTP Telegram lambat", async () => {
  const sendMod = require("../bot/send");
  const configMod = require("../bot/config");
  const agentToolsMod = require("../agentTools");
  const dbMod = require("../dbHelper");

  const origSendRichDraft = sendMod.sendRichDraft;
  const origSendRichLongMessage = sendMod.sendRichLongMessage;
  const origGetClient = configMod.getClient;
  const origGetClientForModel = configMod.getClientForModel;
  const origGetModelChain = configMod.getModelChain;
  const origGetConfig = configMod.getConfig;
  const origExecuteTool = agentToolsMod.executeTool;
  const origSaveMemory = dbMod.saveMemory;

  const agentLoopPath = require.resolve("../bot/agentLoop");
  const prevAgentLoop = require.cache[agentLoopPath];
  delete require.cache[agentLoopPath];

  const sid = `test_nonblock_draft_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);

  let draftCalls = 0;
  let draftAfterFinal = 0;
  let finalSent = false;
  let toolRunCount = 0;

  try {
    let llmRound = 0;
    const fakeClient = {
      chat: {
        completions: {
          create: async () => {
            llmRound++;
            if (llmRound === 1) {
              // 4 tool sekuensial (write tidak masuk PARALLEL_SAFE_TOOLS)
              const toolCalls = [0, 1, 2, 3].map((i) => ({
                index: i,
                id: `tc_${i}`,
                type: "function",
                function: { name: "write", arguments: JSON.stringify({ file_path: `/workspace/work/f${i}.txt`, content: "hi" }) }
              }));
              return (async function* () {
                yield { choices: [{ delta: { tool_calls: toolCalls } }] };
              })();
            }
            return (async function* () {
              yield { choices: [{ delta: { content: "Selesai semua!" } }] };
            })();
          }
        }
      }
    };

    // Simulasi Telegram API lambat 180ms per sendRichDraft
    sendMod.sendRichDraft = async () => {
      draftCalls++;
      if (finalSent) draftAfterFinal++;
      await new Promise((r) => setTimeout(r, 180));
      return true;
    };
    sendMod.sendRichLongMessage = async (_chatId, text) => {
      finalSent = true;
      return { message_id: 999, text };
    };
    configMod.getClient = () => fakeClient;
    configMod.getConfig = () => ({ model: "mock-fast-model" });
    configMod.getModelChain = () => ["mock-fast-model"];
    configMod.getClientForModel = () => ({ client: fakeClient, target: { modelName: "mock-fast-model", providerName: "default" } });
    agentToolsMod.executeTool = async (name) => {
      toolRunCount++;
      await new Promise((r) => setTimeout(r, 5));
      return `ok:${name}:${toolRunCount}`;
    };
    dbMod.saveMemory = async () => {};

    const { executeAICompletionAndReply } = require("../bot/agentLoop");

    const fakeMsg = {
      chat: { id: 99112233, type: "private" },
      message_id: 1,
      from: { id: 99112233, first_name: "Tester" }
    };

    const t0 = Date.now();
    await executeAICompletionAndReply({
      msg: fakeMsg,
      sessionId: sid,
      messages: [
        { role: "system", content: "Test system" },
        { role: "user", content: "Tulis 4 file" }
      ],
      userPromptForFiles: "Tulis 4 file",
      typing: null
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(toolRunCount, 4, "Ke-4 tool harus tereksekusi");
    assert.equal(finalSent, true, "Jawaban final harus terkirim");
    assert.equal(draftAfterFinal, 0, "Tidak boleh ada draft terkirim setelah pesan final");
    // Kalau blocking: (1 init + 4 pre-tool + 4 post-tool) * 180ms = ~1620ms!
    // Dengan non-blocking coalesced queue + parallel disjoint writes, seluruh giliran harus jauh di bawah 700ms!
    assert.ok(
      elapsedMs < 700,
      `Non-blocking draft harus cepat (terukur ${elapsedMs}ms, draftCalls=${draftCalls}; versi blocking ~1600ms+)`
    );
    assert.ok(draftCalls >= 1 && draftCalls <= 4, `Draft harus ter-coalesce (terkirim ${draftCalls}x, bukan 9x spam)`);
  } finally {
    sendMod.sendRichDraft = origSendRichDraft;
    sendMod.sendRichLongMessage = origSendRichLongMessage;
    configMod.getClient = origGetClient;
    configMod.getClientForModel = origGetClientForModel;
    configMod.getModelChain = origGetModelChain;
    configMod.getConfig = origGetConfig;
    agentToolsMod.executeTool = origExecuteTool;
    dbMod.saveMemory = origSaveMemory;
    if (prevAgentLoop) require.cache[agentLoopPath] = prevAgentLoop;
    else delete require.cache[agentLoopPath];
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Speed #3: Rolling Parallel Tool Scheduler ala dsh-agent-loop (read batch, disjoint writes, delivery batch, & same-path guard)", async () => {
  const { partitionToolCallBatches, runWithConcurrencyPool, MAX_PARALLEL_TOOL_CALLS } = require("../bot/agentLoop");
  assert.ok(MAX_PARALLEL_TOOL_CALLS >= 10);

  const items = [
    { fnName: "read", fnArgs: { file_path: "/workspace/work/a.js" } },
    { fnName: "read", fnArgs: { file_path: "/workspace/work/b.js" } },
    { fnName: "write", fnArgs: { file_path: "/workspace/work/index.html" } },
    { fnName: "write", fnArgs: { file_path: "/workspace/work/styles.css" } },
    { fnName: "write", fnArgs: { file_path: "/workspace/work/script.js" } },
    { fnName: "edit", fnArgs: { file_path: "/workspace/work/script.js" } }, // sama path -> harus pecah batch!
    { fnName: "bash", fnArgs: { command: "node --check script.js" } },
    { fnName: "send_photo", fnArgs: { file_path: "/workspace/artifacts/1.png" } },
    { fnName: "send_photo", fnArgs: { file_path: "/workspace/artifacts/2.png" } },
    { fnName: "send_file", fnArgs: { file_path: "/workspace/artifacts/site.zip" } }
  ];

  const batches = partitionToolCallBatches(items, 10);
  assert.equal(batches.length, 5);
  assert.deepEqual(
    batches.map((b) => ({ kind: b.kind, parallel: b.parallel, count: b.items.length })),
    [
      { kind: "read", parallel: true, count: 2 },
      { kind: "write", parallel: true, count: 3 },
      { kind: "write", parallel: false, count: 1 },
      { kind: "serial", parallel: false, count: 1 },
      { kind: "delivery", parallel: true, count: 3 }
    ]
  );

  // Pastikan rolling pool menghormati cap concurrency dan mempertahankan urutan output
  let running = 0;
  let peak = 0;
  const out = await runWithConcurrencyPool([1, 2, 3, 4, 5, 6], 3, async (x) => {
    running++;
    if (running > peak) peak = running;
    await new Promise((r) => setTimeout(r, 15));
    running--;
    return x * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.equal(peak, 3);
});

test("Speed #4: compressImageForVision mengecilkan PNG besar >150KB ke JPEG <=1280px & lewati file kecil", () => {
  const { execFileSync } = require("child_process");
  const { compressImageForVision } = require("../tools/visionDoc");

  // Buat PNG berisik 1600x1200 (>150KB) lewat Python PIL
  const bigPng = execFileSync(
    "python3",
    [
      "-c",
      "import sys, io, os; from PIL import Image; im = Image.frombytes('RGB', (1600, 1200), os.urandom(1600*1200*3)); b = io.BytesIO(); im.save(b, format='PNG'); sys.stdout.buffer.write(b.getvalue())"
    ],
    { maxBuffer: 15 * 1024 * 1024 }
  );
  assert.ok(bigPng.length > 200 * 1024, `PNG uji harus >200KB, dapat ${bigPng.length}`);

  const comp = compressImageForVision(bigPng, "image/png");
  assert.equal(comp.compressed, true);
  assert.equal(comp.mime, "image/jpeg");
  assert.ok(comp.buffer.length < bigPng.length / 2, `Hasil JPEG (${comp.buffer.length}) harus jauh lebih kecil dari PNG (${bigPng.length})`);

  // File kecil tidak perlu dikompresi (zero overhead)
  const tiny = Buffer.from("tiny-image-bytes");
  const unchanged = compressImageForVision(tiny, "image/png");
  assert.equal(unchanged.compressed, false);
  assert.equal(unchanged.buffer, tiny);
});

test("Speed #5: Mid-Turn Compressor memadatkan pesan saat melebihi batas jumlah pesan (anti '400 Too many messages max 100')", async () => {
  const { maybeCompressMidTurnMessages, DEFAULT_MAX_API_MESSAGES } = require("../bot/midTurnCompressor");
  assert.equal(DEFAULT_MAX_API_MESSAGES, 80);

  const msgs = [
    { role: "system", content: "System" },
    { role: "user", content: "Bikin website portofolio" }
  ];
  // Tambahkan 45 pasangan assistant(tool_call)+tool (= 92 pesan total, tapi karakter sangat kecil!)
  for (let i = 1; i <= 45; i++) {
    msgs.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `c_${i}`, type: "function", function: { name: "bash", arguments: `{"command":"echo ${i}"}` } }]
    });
    msgs.push({ role: "tool", tool_call_id: `c_${i}`, content: `ok ${i}` });
  }
  assert.equal(msgs.length, 92);

  const res = await maybeCompressMidTurnMessages(msgs, {
    sessionId: `test_msgcap_${process.pid}`,
    thresholdChars: 999_999, // sengaja sangat besar agar hanya dipicu oleh maxMessages!
    maxMessages: 60
  });

  assert.equal(res.compressed, true);
  assert.equal(res.compressedByCount, true);
  assert.ok(msgs.length <= 60, `Jumlah pesan harus turun <= 60 (sekarang ${msgs.length})`);
  // Pastikan tidak ada tool_call_id yatim
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === "tool") {
      assert.ok(i > 0 && (msgs[i - 1].role === "assistant" || msgs[i - 1].role === "tool"));
    }
  }
});

test("Speed #6: autoActivateDeferredToolsForText langsung mengaktifkan start_web_preview untuk prompt 'web portoo'", () => {
  const { autoActivateDeferredToolsForText, getActiveBuiltinToolDefinitions } = require("../tools/definitions");
  const sid = `test_web_act_${process.pid}`;
  const res = autoActivateDeferredToolsForText(sid, "web portoo");
  assert.ok(res.builtin.includes("start_web_preview"), "start_web_preview harus otomatis aktif");
  assert.equal(res.mcpServers.includes("browser"), false, "MCP browser berat tidak boleh ikut aktif hanya karena kata 'web'");
  const names = new Set(getActiveBuiltinToolDefinitions(sid).map((t) => t.function.name));
  assert.equal(names.has("start_web_preview"), true);
});
