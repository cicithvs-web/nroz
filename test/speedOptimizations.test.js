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
    // Dengan non-blocking coalesced queue, seluruh giliran harus jauh di bawah 700ms!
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
