/**
 * Uji ujung-ke-ujung `executeAICompletionAndReply` dengan transport WhatsApp:
 *   - Model memanggil 1 tool -> tool menerima `context.bot === waBotProxy`
 *   - Jawaban final dikirim ke `transport.sendFinalAnswer` (BUKAN Telegram `sendRichLongMessage`)
 *   - `saveMemory` menerima `telegramMessageId = null` (aman untuk kolom BIGINT PostgreSQL)
 *   - `transport.deliverFiles` & `transport.stopTyping` dipanggil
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

const savedMemory = [];
const toolCallsSeen = [];
let telegramSendCalled = false;
let script = [];

function streamOf(resp) {
  return (async function* () {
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
}

const fakeClient = {
  chat: {
    completions: {
      create: async () => {
        const next = script.shift();
        if (!next) throw new Error("skrip model habis");
        return streamOf(next);
      }
    }
  }
};

const realConfig = require(path.join(ROOT, "bot/config.js"));
stub("bot/config.js", {
  ...realConfig,
  getClient: () => fakeClient,
  getConfig: () => ({ model: "fake-hermes-model" }),
  getModelChain: () => [],
  createChatCompletionWithRetry: (c, p) => c.chat.completions.create(p)
});

const realTools = require(path.join(ROOT, "agentTools.js"));
stub("agentTools.js", {
  ...realTools,
  getAllToolDefinitions: () => [{ type: "function", function: { name: "send_photo", parameters: {} } }],
  executeTool: async (name, args, context) => {
    toolCallsSeen.push({ name, args, hasWaProxy: Boolean(context?.bot?._isWhatsAppProxy) });
    return "✅ Foto berhasil dikirim";
  }
});

const realSend = require(path.join(ROOT, "bot/send.js"));
stub("bot/send.js", {
  ...realSend,
  sendRichLongMessage: async () => {
    telegramSendCalled = true;
    return { message_id: 999 };
  },
  replyText: async () => {
    telegramSendCalled = true;
  },
  sendRichDraft: async () => {
    telegramSendCalled = true;
    return true;
  },
  stopTyping: () => {}
});

const realDb = require(path.join(ROOT, "dbHelper.js"));
stub("dbHelper.js", {
  ...realDb,
  saveMemory: async (sessionId, role, content, telegramMessageId, extra = {}) => {
    savedMemory.push({ sessionId, role, content, telegramMessageId, hasTranscript: Boolean(extra.transcript) });
  }
});

stub("bot/compaction.js", { triggerBackgroundCompaction: () => {} });
stub("bot/knowledge.js", { ...require(path.join(ROOT, "bot/knowledge.js")), ingestChatMessage: async () => {} });
stub("bot/fileDelivery.js", { handleGeneratedFiles: async () => {} });

const { executeAICompletionAndReply } = require(path.join(ROOT, "bot/agentLoop.js"));
const { buildMessagesWithSystem } = require(path.join(ROOT, "bot/prompt.js"));
const { WORKSPACE_BASE } = require(path.join(ROOT, "workspaceMemoryManager.js"));

const sid = `wa_test_${process.pid}_${Date.now()}`;

test.after(() => {
  try {
    fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
  } catch (_) {}
});

test("agentLoop dengan transport WhatsApp: tool pakai waProxy, jawaban lewat transport, DB telegramMessageId=null", async () => {
  script = [
    {
      content: "",
      tool_calls: [{ id: "tc_wa_1", name: "send_photo", args: { file_path: "/workspace/artifacts/chart.png" } }]
    },
    {
      content: "Berikut hasil grafik **penjualan** untukmu."
    }
  ];

  const finalDelivered = [];
  let filesDelivered = false;
  let typingStopped = false;
  const fakeWaProxy = { _isWhatsAppProxy: true };

  const transport = {
    platform: "whatsapp",
    bot: fakeWaProxy,
    stopTyping: () => {
      typingStopped = true;
    },
    replyText: async (text) => {
      finalDelivered.push({ kind: "reply", text });
    },
    sendFinalAnswer: async (answer, meta) => {
      finalDelivered.push({ kind: "final", answer, meta });
      return { message_id: null, memoryMessageId: null };
    },
    deliverFiles: async () => {
      filesDelivered = true;
    }
  };

  const syntheticMsg = {
    chat: { id: "wa:7368157605:628123456@s.whatsapp.net", type: "private" },
    from: { id: "628123456", first_name: "Tester" },
    message_id: 1,
    _isWhatsApp: true
  };

  const messages = buildMessagesWithSystem(
    [
      { role: "system", content: "Channel aktif: WhatsApp" },
      { role: "user", content: "Buatkan grafik penjualan" }
    ],
    sid
  );

  // Verifikasi Hermes prefix-cache invariant: tetap tepat 1 pesan system di indeks 0
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  assert.equal(messages[0].role, "system");
  assert.ok(messages[messages.length - 1].content.includes("Channel aktif: WhatsApp"));

  await executeAICompletionAndReply({
    msg: syntheticMsg,
    sessionId: sid,
    messages,
    userPromptForFiles: "Buatkan grafik penjualan",
    typing: null,
    transport
  });

  assert.equal(telegramSendCalled, false, "Jalur Telegram tidak boleh dipanggil saat memakai transport WA");
  assert.equal(typingStopped, true);
  assert.equal(filesDelivered, true);
  assert.equal(toolCallsSeen.length, 1);
  assert.equal(toolCallsSeen[0].hasWaProxy, true);
  assert.equal(finalDelivered.length, 1);
  assert.equal(finalDelivered[0].kind, "final");
  assert.ok(finalDelivered[0].answer.includes("penjualan"));

  assert.equal(savedMemory.length, 1);
  assert.equal(savedMemory[0].sessionId, sid);
  assert.equal(savedMemory[0].telegramMessageId, null);
  assert.equal(savedMemory[0].hasTranscript, true);
});
