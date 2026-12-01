const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { maybeCompressMidTurnMessages, buildLlmDigest } = require("../bot/midTurnCompressor");
const { pruneToolOutputsSlidingWindow, traceArgs, failureDetail } = require("../bot/agentLoop");
const budget = require("../bot/contextBudget");
const { selectHistoryWithinBudget } = require("../dbHelper");
const {
  WORKSPACE_BASE,
  saveTurnTrace,
  loadTurnTraces,
  clearTurnTraces,
  formatTurnTraces,
  saveTurnCheckpoint,
  getInjectedMemoryContext,
  invalidateMemorySnapshot
} = require("../workspaceMemoryManager");

// ---------------------------------------------------------------------------
// 1. Mid-Turn Compression membaca output tool asli, bukan versi yang sudah dipangkas
// ---------------------------------------------------------------------------

function buildLongTurn(nSteps, { failAt = -1 } = {}) {
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "perbaiki bug di server" }
  ];
  const originals = new Map();
  for (let i = 0; i < nSteps; i++) {
    const id = `c${i}`;
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "file_read", arguments: JSON.stringify({ path: `src/f${i}.js` }) } }]
    });
    let out = `File src/f${i}.js\n` + "x".repeat(3000);
    if (i === 2) out = `File src/f2.js\nBUG_PENTING: const PORT = 3001 di baris 42\n` + "x".repeat(3000);
    if (i === failAt) out = `❌ Perintah gagal (exit code 1)\n` + "y".repeat(3000) + "\nTypeError: cannot read properties of undefined (reading 'listen')";
    messages.push({ role: "tool", tool_call_id: id, content: out });
    originals.set(id, out);
  }
  return { messages, originals };
}

const MTC_SESSIONS = [`test_mtc_${process.pid}`, `test_mtc2_${process.pid}`];
test.after(() => {
  for (const sid of MTC_SESSIONS) fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
});

function fakeClient(capture) {
  return {
    chat: {
      completions: {
        create: async (p) => {
          capture.push(p.messages[0].content);
          return { choices: [{ message: { content: `Ringkasan LLM ke-${capture.length}: port 3001 di baris 42 sudah dicatat.` } }] };
        }
      }
    }
  };
}

test("peringkas tengah-giliran menerima isi output asli walau pesan tool sudah dipangkas", async () => {
  const { messages, originals } = buildLongTurn(30, { failAt: 5 });
  pruneToolOutputsSlidingWindow(messages, 8);
  assert.ok(!messages.some((m) => m.role === "tool" && String(m.content).includes("BUG_PENTING")), "prasyarat: sudah terpangkas");

  const prompts = [];
  const res = await maybeCompressMidTurnMessages(messages, {
    client: fakeClient(prompts),
    model: "m",
    sessionId: `test_mtc_${process.pid}`,
    thresholdChars: 20_000,
    originalToolOutputs: originals
  });

  assert.equal(res.compressed, true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /BUG_PENTING: const PORT = 3001 di baris 42/);
  assert.match(prompts[0], /Langkah #6 \(GAGAL\)/);
  assert.match(prompts[0], /TypeError: cannot read properties of undefined/, "ekor error ikut terbawa");
  assert.ok(!originals.has("c0") && originals.has("c29"), "output langkah yang sudah diringkas dibebaskan dari Map");
});

test("fallback deterministik juga memakai output asli + ekor error", async () => {
  const { messages, originals } = buildLongTurn(20, { failAt: 1 });
  pruneToolOutputsSlidingWindow(messages, 8);
  await maybeCompressMidTurnMessages(messages, { sessionId: MTC_SESSIONS[0], thresholdChars: 10_000, originalToolOutputs: originals });
  const synthetic = messages.find((m) => m.role === "user" && String(m.content).includes("KOMPRESI KONTEKS"));
  assert.ok(synthetic);
  assert.match(synthetic.content, /error: .*TypeError: cannot read properties/);
});

test("kompresi kedua menggabungkan ringkasan sebelumnya, tidak menumpuk pesan sintetis", async () => {
  const { messages, originals } = buildLongTurn(20);
  const prompts = [];
  const client = fakeClient(prompts);
  const opts = { client, model: "m", sessionId: `test_mtc2_${process.pid}`, thresholdChars: 10_000, originalToolOutputs: originals };

  assert.equal((await maybeCompressMidTurnMessages(messages, opts)).compressed, true);
  for (let i = 100; i < 115; i++) {
    const id = `c${i}`;
    const out = `File baru ${i}\n` + "z".repeat(3000);
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "file_read", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: id, content: out });
    originals.set(id, out);
  }
  assert.equal((await maybeCompressMidTurnMessages(messages, opts)).compressed, true);

  const synthetic = messages.filter((m) => m.role === "user" && String(m.content).includes("KOMPRESI KONTEKS"));
  assert.equal(synthetic.length, 1, "hanya satu pesan ringkasan setelah dua kali kompresi");
  assert.match(prompts[1], /\[Ringkasan Sebelumnya\]:\nRingkasan LLM ke-1/);
  assert.equal(messages[0].content, "SYS");
  assert.equal(messages[1].content, "perbaiki bug di server");
});

test("digest LLM dibatasi total karakter", () => {
  const { messages, originals } = buildLongTurn(80);
  const units = messages.slice(2).reduce((acc, m) => {
    if (m.role === "assistant") acc.push([m]);
    else acc[acc.length - 1].push(m);
    return acc;
  }, []);
  const digest = buildLlmDigest(units, originals, 10_000);
  assert.ok(digest.length <= 10_000 + 60, `panjang digest ${digest.length}`);
  assert.match(digest, /Langkah #80/, "langkah terbaru dipertahankan");
});

// ---------------------------------------------------------------------------
// 2. Anggaran konteks berbasis token
// ---------------------------------------------------------------------------

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const CLEAN_ENV = {
  MODEL_CONTEXT_TOKENS: undefined,
  CONTEXT_MAX_TOKENS: undefined,
  CONTEXT_CHARS_PER_TOKEN: undefined,
  MID_TURN_COMPRESS_RATIO: undefined,
  MID_TURN_COMPRESS_CHARS: undefined,
  HISTORY_BUDGET_RATIO: undefined,
  HISTORY_MAX_MESSAGES: undefined,
  HISTORY_MIN_MESSAGES: undefined
};

test("context window ditebak dari nama model dan bisa dipaksa lewat env", () => {
  withEnv(CLEAN_ENV, () => {
    assert.equal(budget.getModelContextTokens("anthropic/claude-sonnet-4"), 200_000);
    assert.equal(budget.getModelContextTokens("gpt-4o-mini"), 128_000);
    assert.equal(budget.getModelContextTokens("gemini-2.5-pro"), 1_000_000);
    assert.equal(budget.getModelContextTokens("qwen-coder-32k"), 32_000);
    assert.equal(budget.getModelContextTokens("gpt-4-0613"), 8_192);
    assert.equal(budget.getModelContextTokens("o3-mini"), 200_000);
    assert.equal(budget.getModelContextTokens("model-antah-berantah"), 128_000);
    // Window efektif diplafon CONTEXT_MAX_TOKENS (default 128k)
    assert.equal(budget.getEffectiveContextTokens("gemini-2.5-pro"), 128_000);
    assert.equal(budget.getEffectiveContextTokens("qwen-coder-32k"), 32_000);
  });
  withEnv({ ...CLEAN_ENV, MODEL_CONTEXT_TOKENS: "65536" }, () => {
    assert.equal(budget.getModelContextTokens("claude-opus"), 65_536);
  });
});

test("ambang kompresi mengikuti window model; MID_TURN_COMPRESS_CHARS tetap dihormati", () => {
  withEnv(CLEAN_ENV, () => {
    budget.resetCalibrations();
    // 32k * 0.7 * 3.5
    assert.equal(budget.getMidTurnCompressThresholdChars("qwen-coder-32k"), 78_400);
    // 128k * 0.7 * 3.5
    assert.equal(budget.getMidTurnCompressThresholdChars("claude-sonnet-4"), 313_600);
  });
  withEnv({ ...CLEAN_ENV, MID_TURN_COMPRESS_CHARS: "90000" }, () => {
    assert.equal(budget.getMidTurnCompressThresholdChars("claude-sonnet-4"), 90_000);
  });
});

test("anggaran riwayat dihitung dari window model", () => {
  withEnv(CLEAN_ENV, () => {
    const b = budget.getHistoryBudget("qwen-coder-32k");
    assert.equal(b.maxChars, Math.floor(32_000 * 0.15 * 3.5));
    assert.equal(b.maxMessages, 40);
    assert.equal(b.minMessages, 4);
  });
});

test("selectHistoryWithinBudget: anggaran karakter, minimum, maksimum, dan pembuka user", () => {
  // Terbaru -> terlama
  const rows = [];
  for (let i = 20; i >= 1; i--) rows.push({ role: i % 2 === 0 ? "assistant" : "user", content: `m${i} ` + "a".repeat(96) });

  const byChars = selectHistoryWithinBudget(rows, { maxChars: 1000, maxMessages: 40, minMessages: 2 });
  assert.ok(byChars.length <= 10);
  assert.equal(byChars[byChars.length - 1].content.slice(0, 3), "m20", "pesan terbaru di akhir");
  assert.equal(byChars[0].role, "user", "dibuka pesan user");

  const huge = [{ role: "user", content: "x".repeat(50_000) }, { role: "assistant", content: "y" }];
  assert.equal(selectHistoryWithinBudget(huge, { maxChars: 100, minMessages: 1 }).length, 1, "minimum tetap diambil");

  assert.equal(selectHistoryWithinBudget(rows, { maxChars: Infinity, maxMessages: 6, minMessages: 0 }).length <= 6, true);
  // Perilaku lama getHistoryForAI(chatId, 12): tepat 12 pesan, tanpa membuang pembuka assistant
  assert.equal(selectHistoryWithinBudget(rows, { maxMessages: 12, minMessages: 12 }).length, 12);
});

// ---------------------------------------------------------------------------
// 3. Jejak kerja tool antar giliran
// ---------------------------------------------------------------------------

test("traceArgs dan failureDetail menangkap path lengkap, perintah, dan ekor error", () => {
  assert.equal(traceArgs({ path: "/workspace/work/src/server.js", content: "panjang..." }), "path=/workspace/work/src/server.js");
  assert.equal(traceArgs({ command: "npm  test\n--grep login" }), "command=npm test --grep login");
  const detail = failureDetail("❌ gagal\n" + "log ".repeat(500) + "Error: EADDRINUSE :::3000");
  assert.ok(detail.length <= 400);
  assert.match(detail, /EADDRINUSE :::3000$/);
});

test("jejak kerja disimpan per giliran, maksimal 3, dan disisipkan ke konteks giliran berikutnya", () => {
  const sid = `test_trace_${process.pid}_${Date.now()}`;
  try {
    assert.deepEqual(loadTurnTraces(sid), []);
    assert.equal(saveTurnTrace(sid, { userRequest: "tanpa tool", steps: [] }), null, "giliran tanpa tool tidak dicatat");

    for (let t = 1; t <= 4; t++) {
      saveTurnTrace(sid, {
        status: "done",
        userRequest: `tugas ${t}`,
        steps: [
          { n: 1, desc: "membaca server.js", ok: true, result: "120 baris", args: "path=/workspace/work/server.js" },
          {
            n: 2,
            desc: "menjalankan `npm test`",
            ok: false,
            result: "Perintah gagal (exit code 1)",
            args: "command=npm test",
            detail: `TypeError di giliran ${t}`
          }
        ],
        finalNote: "Ketemu error di test."
      });
    }
    const traces = loadTurnTraces(sid);
    assert.equal(traces.length, 3);
    assert.equal(traces[0].userRequest, "tugas 2");

    invalidateMemorySnapshot(sid);
    const ctx = getInjectedMemoryContext(sid, { useFrozenSnapshot: true });
    assert.match(ctx, /\[Jejak Kerja Tool dari Giliran-Giliran Terakhir\]/);
    assert.match(ctx, /Giliran terakhir .*permintaan: tugas 4/);
    assert.match(ctx, /\[path=\/workspace\/work\/server\.js\]/);
    assert.match(ctx, /error: TypeError di giliran 4/);
    assert.doesNotMatch(ctx, /tugas 1/);

    clearTurnTraces(sid);
    assert.deepEqual(loadTurnTraces(sid), []);
  } finally {
    invalidateMemorySnapshot(sid);
    fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
  }
});

test("giliran terpotong tidak diulang di jejak kerja bila checkpoint-nya ada", () => {
  const sid = `test_trace_cp_${process.pid}_${Date.now()}`;
  try {
    const steps = [{ n: 1, desc: "menulis index.html", ok: true, result: "ok" }];
    saveTurnTrace(sid, { status: "done", userRequest: "giliran selesai", steps });
    saveTurnTrace(sid, { status: "stopped", userRequest: "giliran terpotong", steps });
    saveTurnCheckpoint(sid, { status: "stopped", userRequest: "giliran terpotong", steps, lastAssistantNote: "" });

    invalidateMemorySnapshot(sid);
    const ctx = getInjectedMemoryContext(sid);
    const traceSection = ctx.split("[Pekerjaan Tertunda")[0];
    assert.match(traceSection, /giliran selesai/);
    assert.doesNotMatch(traceSection, /giliran terpotong/);
    assert.match(ctx, /\[Pekerjaan Tertunda dari Giliran Sebelumnya\]:[\s\S]*giliran terpotong/);
  } finally {
    invalidateMemorySnapshot(sid);
    fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
  }
});

test("langkah gagal lama tetap tampil walau di luar jendela langkah terbaru", () => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ n: i + 1, ok: i !== 2, desc: `langkah ${i + 1}`, result: "" }));
  steps[2].detail = "Error: listen EADDRINUSE :::3001";
  const text = formatTurnTraces([{ status: "done", userRequest: "x", totalSteps: 30, steps, savedAt: "t" }]);
  assert.match(text, /3\. ❌ langkah 3\n\s+error: Error: listen EADDRINUSE :::3001/);
  assert.match(text, /30\. ✅ langkah 30/);
  assert.doesNotMatch(text, /✅ langkah 5\n/);
});

test("format jejak kerja menghormati anggaran karakter", () => {
  const manySteps = Array.from({ length: 40 }, (_, i) => ({
    n: i + 1,
    ok: true,
    desc: `langkah panjang ${i} ` + "d".repeat(100),
    result: "r".repeat(150)
  }));
  const traces = [1, 2, 3].map((t) => ({ status: "done", userRequest: `t${t}`, totalSteps: 40, steps: manySteps, savedAt: "x" }));
  const text = formatTurnTraces(traces, { budget: 2000 });
  assert.ok(text.length <= 2000 + 200, `panjang ${text.length}`);
  assert.match(text, /permintaan: t3/, "giliran terbaru selalu ada");
});
