/**
 * Uji ujung-ke-ujung agentLoop dengan model, Telegram, dan DB tiruan (stub require cache):
 * giliran 1 memakai tool -> transkrip tersimpan; giliran 2 menerima transkrip itu di riwayat;
 * usage.prompt_tokens dari stream dipakai untuk memutuskan kompresi.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
function stub(rel, exportsObj) {
  const p = require.resolve(path.join(ROOT, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

const saved = []; // baris chat_memory tiruan
const requests = []; // payload yang dikirim ke "model"
let script = []; // antrean respons model: { content, tool_calls?, promptTokens }

function streamOf(resp) {
  return (async function* () {
    if (resp.content) yield { choices: [{ index: 0, delta: { content: resp.content } }] };
    for (let index = 0; index < (resp.tool_calls || []).length; index++) {
      const tc = resp.tool_calls[index];
      yield { choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }] };
    }
    yield { choices: [{ index: 0, delta: {}, finish_reason: resp.tool_calls ? "tool_calls" : "stop" }] };
    if (resp.promptTokens) yield { choices: [], usage: { prompt_tokens: resp.promptTokens, completion_tokens: 10 } };
  })();
}

const client = {
  chat: {
    completions: {
      create: async (p) => {
        if (!p.tools) return { choices: [{ message: { content: "ringkasan langkah lama" } }] }; // peringkas
        requests.push(JSON.parse(JSON.stringify(p.messages)));
        const resp = script.shift();
        if (!resp) throw new Error("skrip model habis");
        return streamOf(resp);
      }
    }
  }
};

const realConfig = require(path.join(ROOT, "bot/config.js"));
stub("bot/config.js", {
  ...realConfig,
  getClient: () => client,
  getConfig: () => ({ model: "fake-model-32k" }),
  getModelChain: () => [],
  createChatCompletionWithRetry: (c, p) => c.chat.completions.create(p)
});
const realTools = require(path.join(ROOT, "agentTools.js"));
stub("agentTools.js", {
  ...realTools,
  getAllToolDefinitions: () => [{ type: "function", function: { name: "file_read", parameters: {} } }],
  executeTool: async (name, args) =>
    name === "run_command"
      ? "❌ Perintah gagal (exit code 1)\n" + "log\n".repeat(100) + "Error: listen EADDRINUSE :::3001"
      : `isi ${args.path}\n` + "x".repeat(Number(args.size) || 300)
});
const realSend = require(path.join(ROOT, "bot/send.js"));
stub("bot/send.js", {
  ...realSend,
  sendRichLongMessage: async () => ({ message_id: saved.length + 100 }),
  replyText: async () => {},
  sendRichDraft: async () => true,
  stopTyping: () => {}
});
const realDb = require(path.join(ROOT, "dbHelper.js"));
stub("dbHelper.js", {
  ...realDb,
  saveMemory: async (chatId, role, content, mid, extra = {}) => saved.push({ role, content, transcript: extra.transcript || null })
});
stub("bot/compaction.js", { triggerBackgroundCompaction: () => {} });
stub("bot/knowledge.js", { ...require(path.join(ROOT, "bot/knowledge.js")), ingestChatMessage: async () => {} });
stub("bot/fileDelivery.js", { handleGeneratedFiles: async () => {} });

const { executeAICompletionAndReply } = require(path.join(ROOT, "bot/agentLoop.js"));
const { buildMessagesWithSystem } = require(path.join(ROOT, "bot/prompt.js"));
const { expandHistoryWithTranscripts } = require(path.join(ROOT, "bot/turnTranscript.js"));
const { WORKSPACE_BASE, invalidateMemorySnapshot } = require(path.join(ROOT, "workspaceMemoryManager.js"));
const { resetCalibrations } = require(path.join(ROOT, "bot/contextBudget.js"));

const sid = `test_e2e_${process.pid}_${Date.now()}`;
const msg = { chat: { id: -100, type: "group" }, message_id: 1 };

test.after(() => {
  invalidateMemorySnapshot(sid);
  fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
});

async function runTurn(userText) {
  saved.push({ role: "user", content: userText, transcript: null });
  const rows = saved.map((r) => ({ ...r }));
  const history = expandHistoryWithTranscripts(rows, { transcriptMaxChars: 50_000 });
  await executeAICompletionAndReply({
    msg,
    sessionId: sid,
    messages: buildMessagesWithSystem(history, sid),
    userPromptForFiles: userText,
    typing: null
  });
}

test("transkrip giliran 1 sampai ke model di giliran 2", async () => {
  delete process.env.MID_TURN_COMPRESS_CHARS;
  resetCalibrations();
  script = [
    { tool_calls: [{ id: "t1", name: "file_read", args: { path: "/workspace/work/server.js" } }], promptTokens: 5000 },
    { tool_calls: [{ id: "t2", name: "run_command", args: { command: "npm test" } }], promptTokens: 5200 },
    { content: "Test gagal karena port bentrok.", promptTokens: 5400 }
  ];
  await runTurn("jalankan test server");

  const answer = saved[saved.length - 1];
  assert.equal(answer.role, "assistant");
  assert.equal(answer.content, "Test gagal karena port bentrok.");
  assert.ok(answer.transcript, "transkrip tersimpan bersama jawaban");
  assert.match(answer.transcript, /EADDRINUSE :::3001/);

  script = [{ content: "Saya ganti port-nya.", promptTokens: 6000 }];
  await runTurn("benerin error tadi");

  const sentTurn2 = requests[requests.length - 1];
  const toolMsgs = sentTurn2.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 2, "dua hasil tool dari giliran 1 ikut dikirim");
  assert.match(toolMsgs[1].content, /Error: listen EADDRINUSE :::3001/);
  const lastUser = sentTurn2[sentTurn2.length - 1].content;
  assert.match(lastUser, /^benerin error tadi/);
  assert.doesNotMatch(lastUser, /permintaan: jalankan test server/, "jejak ringkas tidak diulang karena transkrip sudah ada");
});

test("usage.prompt_tokens memicu kompresi walau perkiraan karakter masih kecil", async () => {
  resetCalibrations();
  // Window model "fake-model-32k" = 32.000 token; target 70% = 22.400 token.
  const reads = [];
  for (let i = 0; i < 12; i++) {
    reads.push({
      tool_calls: [{ id: `r${i}`, name: "file_read", args: { path: `/workspace/work/f${i}.js`, size: 2000 } }],
      // Token asli melonjak (mis. skema tools besar): melewati 22.400 sejak ronde ke-8
      promptTokens: 15_000 + i * 1000
    });
  }
  script = [...reads, { content: "selesai", promptTokens: 20_000 }];
  await runTurn("baca semua file");

  const sentChars = requests.slice(-13).map((msgs) => msgs.reduce((n, m) => n + String(m.content || "").length, 0));
  // Perkiraan karakter saja (32.000 × 3.5 × 0.7 = 78.400) tidak akan pernah memicu kompresi di sini
  assert.ok(Math.max(...sentChars) < 78_400);
  const compressedSeen = requests.slice(-13).some((msgs) => msgs.some((m) => /KOMPRESI KONTEKS/.test(String(m.content || ""))));
  assert.ok(compressedSeen, "kompresi terjadi berdasarkan token asli");
});
