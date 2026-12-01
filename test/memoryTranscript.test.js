const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const budget = require("../bot/contextBudget");
const { anthropicUsageToOpenAI, streamAnthropicToOpenAISse } = require("../lib/hermesClient");
const {
  serializeTurnTranscript,
  parseTranscript,
  expandHistoryWithTranscripts,
  describeTranscriptSteps,
  getTranscriptTurnId,
  CANCELLED_TOOL_RESULT
} = require("../bot/turnTranscript");
const { maybeCompressMidTurnMessages, estimateMessagesChars } = require("../bot/midTurnCompressor");
const { buildMessagesWithSystem } = require("../bot/prompt");
const { formatConversationForSummary, cutAtLineBoundary } = require("../bot/compaction");
const { WORKSPACE_BASE, saveTurnTrace, invalidateMemorySnapshot } = require("../workspaceMemoryManager");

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
  TRANSCRIPT_BUDGET_RATIO: undefined
};

// ---------------------------------------------------------------------------
// 1. Token asli dari usage API
// ---------------------------------------------------------------------------

test("usage Anthropic dijumlah dengan token cache", () => {
  assert.deepEqual(
    anthropicUsageToOpenAI({ input_tokens: 120, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000, output_tokens: 300 }),
    { prompt_tokens: 42120, completion_tokens: 300, total_tokens: 42420, prompt_tokens_details: { cached_tokens: 40000 } }
  );
});

test("stream Anthropic: token input dari message_start digabung ke chunk usage", async () => {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 50, cache_read_input_tokens: 9000, output_tokens: 1 } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hai" } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
  ].join("");
  let usage = null;
  for await (const chunk of streamAnthropicToOpenAISse(new Response(sse).body, null, "claude-x")) {
    if (chunk.usage) usage = chunk.usage;
  }
  assert.equal(usage.prompt_tokens, 9050);
  assert.equal(usage.completion_tokens, 42);
});

test("context tracker: ambang kompresi relatif terhadap prompt_tokens asli", () => {
  withEnv(CLEAN_ENV, () => {
    budget.resetCalibrations();
    const t = budget.createContextTracker("claude-sonnet-4"); // window efektif 128k, target 0.7 = 89.600 token
    t.noteRequest(100_000);
    assert.equal(t.noteUsage({ prompt_tokens: 50_000 }), true);
    // Sisa 39.600 token × 3.5 = 138.600 karakter di atas 100.000
    assert.equal(t.thresholdChars(), 238_600);
    assert.equal(t.estimateTokens(135_000), 60_000);

    // Pengukuran kedua mengkalibrasi rasio: +40.000 karakter = +10.000 token -> 4.0 karakter/token
    t.noteRequest(140_000);
    t.noteUsage({ prompt_tokens: 60_000 });
    const cal = budget.getCalibration("claude-sonnet-4");
    assert.equal(cal.cpt, 4);
    assert.equal(budget.getCharsPerToken("claude-sonnet-4"), 4);
    assert.equal(t.thresholdChars(), 140_000 + (89_600 - 60_000) * 4);

    // Ganti model (fallback) -> pengukuran lama tidak dipakai
    t.setModel("qwen-coder-32k");
    assert.equal(t.lastMeasurement, null);
    budget.resetCalibrations();
  });
});

test("context tracker: tanpa usage memakai perkiraan karakter; MID_TURN_COMPRESS_CHARS tetap menang", () => {
  withEnv(CLEAN_ENV, () => {
    budget.resetCalibrations();
    const t = budget.createContextTracker("qwen-coder-32k");
    t.noteRequest(10_000);
    assert.equal(t.noteUsage(undefined), false);
    assert.equal(t.thresholdChars(), budget.getMidTurnCompressThresholdChars("qwen-coder-32k"));
  });
  withEnv({ ...CLEAN_ENV, MID_TURN_COMPRESS_CHARS: "90000" }, () => {
    const t = budget.createContextTracker("claude-sonnet-4");
    t.noteRequest(100_000);
    t.noteUsage({ prompt_tokens: 50_000 });
    assert.equal(t.thresholdChars(), 90_000);
  });
});

test("kalibrasi menolak sampel tidak wajar (mis. gambar base64)", () => {
  budget.resetCalibrations();
  budget.recordUsageSample("m", { chars: 2_000_000, promptTokens: 12_000 }, { chars: 10_000, promptTokens: 10_000 });
  assert.equal(budget.getCalibration("m").cpt, null);
  budget.resetCalibrations();
});

test("estimateMessagesChars menghitung gambar sebagai ukuran tetap, bukan panjang base64", () => {
  const img = "data:image/png;base64," + "A".repeat(500_000);
  const chars = estimateMessagesChars([{ role: "user", content: [{ type: "text", text: "lihat" }, { type: "image_url", image_url: { url: img } }] }]);
  assert.equal(chars, 5 + 3000);
});

// ---------------------------------------------------------------------------
// 2. Transkrip tool lintas giliran
// ---------------------------------------------------------------------------

function turnMessages({ outputSize = 500, failed = false } = {}) {
  return [
    {
      role: "assistant",
      content: "Saya cek dulu.",
      reasoning_content: "pikiran panjang yang tidak perlu disimpan",
      tool_calls: [
        { id: "a1", type: "function", function: { name: "file_read", arguments: '{"path":"/workspace/work/server.js"}' } },
        { id: "a2", type: "function", function: { name: "run_command", arguments: '{"command":"npm test"}' } }
      ]
    },
    { role: "tool", tool_call_id: "a1", content: "const PORT = 3001;\n" + "k".repeat(outputSize) },
    {
      role: "tool",
      tool_call_id: "a2",
      content: failed ? "❌ exit 1\n" + "log\n".repeat(50) + "Error: listen EADDRINUSE :::3001" : "✅ 12 passing"
    }
  ];
}

test("serializeTurnTranscript: buang reasoning, isi hasil tool yang hilang, ganti gambar dengan penanda", () => {
  const msgs = [
    ...turnMessages(),
    { role: "assistant", content: null, tool_calls: [{ id: "a3", type: "function", function: { name: "file_edit", arguments: "{}" } }] },
    // a3 tidak punya hasil (giliran dihentikan)
    { role: "user", content: [{ type: "text", text: "catatan" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }
  ];
  const raw = serializeTurnTranscript(msgs, { turnId: "T1" });
  assert.doesNotMatch(raw, /pikiran panjang/);
  assert.doesNotMatch(raw, /base64/);
  const t = parseTranscript(raw);
  assert.equal(t.turnId, "T1");
  const cancelled = t.messages.find((m) => m.tool_call_id === "a3");
  assert.equal(cancelled.content, CANCELLED_TOOL_RESULT);
  assert.match(t.messages[t.messages.length - 1].content, /\[gambar dilampirkan saat itu\]/);
  assert.equal(serializeTurnTranscript([{ role: "assistant", content: "tanpa tool" }]), null, "giliran tanpa tool tidak disimpan");
});

test("serializeTurnTranscript: output tool besar dipotong kepala+ekor (error di akhir tetap ada)", () => {
  const msgs = turnMessages({ outputSize: 50_000, failed: true });
  msgs[1].content += "\nEKOR_PENTING";
  const t = parseTranscript(serializeTurnTranscript(msgs, { turnId: "T" }));
  const out = t.messages.find((m) => m.tool_call_id === "a1").content;
  assert.ok(out.length < 9000);
  assert.match(out, /^const PORT = 3001;/);
  assert.match(out, /EKOR_PENTING$/);
});

function historyRows() {
  return [
    { role: "user", content: "cek server" },
    { role: "assistant", content: "Port bentrok di 3001.", transcript: serializeTurnTranscript(turnMessages({ failed: true }), { turnId: "OLD" }) },
    { role: "user", content: "oke ganti port" },
    { role: "assistant", content: "Sudah diganti ke 3002.", transcript: serializeTurnTranscript(turnMessages(), { turnId: "NEW" }) },
    { role: "user", content: "benerin error tadi" }
  ];
}

test("expandHistoryWithTranscripts: transkrip disisipkan sebelum jawaban final, terbaru diprioritaskan", () => {
  const all = expandHistoryWithTranscripts(historyRows(), { transcriptMaxChars: 100_000 });
  assert.deepEqual(
    all.map((m) => m.role),
    ["user", "assistant", "tool", "tool", "assistant", "user", "assistant", "tool", "tool", "assistant", "user"]
  );
  assert.equal(getTranscriptTurnId(all[1]), "OLD");
  assert.equal(getTranscriptTurnId(all[4]), null, "jawaban final tidak ditandai");
  assert.equal(all[4].content, "Port bentrok di 3001.");

  // Anggaran hanya cukup untuk satu transkrip -> yang terbaru
  const one = expandHistoryWithTranscripts(historyRows(), { transcriptMaxChars: 1300 });
  const ids = new Set(one.map(getTranscriptTurnId).filter(Boolean));
  assert.deepEqual([...ids], ["NEW"]);

  // Anggaran 0 -> perilaku lama (teks saja)
  assert.equal(expandHistoryWithTranscripts(historyRows(), { transcriptMaxChars: 0 }).length, 5);
});

test("expandHistoryWithTranscripts: versi ringkas dipakai bila versi utuh tidak muat", () => {
  const rows = [
    { role: "user", content: "baca file besar" },
    { role: "assistant", content: "selesai", transcript: serializeTurnTranscript(turnMessages({ outputSize: 7000 }), { turnId: "BIG" }) }
  ];
  const out = expandHistoryWithTranscripts(rows, { transcriptMaxChars: 2000 });
  const tool = out.find((m) => m.tool_call_id === "a1");
  assert.ok(tool, "transkrip tetap disertakan");
  assert.ok(tool.content.length <= 500);
  assert.match(tool.content, /const PORT = 3001/);
});

test("describeTranscriptSteps: daftar langkah untuk peringkas, termasuk ekor error", () => {
  const text = describeTranscriptSteps(serializeTurnTranscript(turnMessages({ failed: true }), { turnId: "x" }));
  assert.match(text, /file_read\(\{"path":"\/workspace\/work\/server\.js"\}\) -> const PORT = 3001;/);
  assert.match(text, /GAGAL run_command\(\{"command":"npm test"\}\).*ekor: .*EADDRINUSE :::3001/);
});

test("buildMessagesWithSystem: jejak .memory tidak diulang untuk giliran yang transkripnya ada di riwayat", () => {
  const sid = `test_tx_prompt_${process.pid}_${Date.now()}`;
  try {
    const steps = [{ n: 1, ok: true, desc: "membaca server.js", result: "ok" }];
    saveTurnTrace(sid, { userRequest: "cek server", steps, turnId: "OLD" });
    saveTurnTrace(sid, { userRequest: "oke ganti port", steps, turnId: "NEW" });
    saveTurnTrace(sid, { userRequest: "giliran tanpa transkrip", steps, turnId: "GONE" });
    invalidateMemorySnapshot(sid);

    const history = expandHistoryWithTranscripts(historyRows(), { transcriptMaxChars: 100_000 });
    const built = buildMessagesWithSystem(history, sid);
    const lastUser = built[built.length - 1].content;
    assert.match(lastUser, /permintaan: giliran tanpa transkrip/);
    assert.doesNotMatch(lastUser, /permintaan: cek server/);
    assert.doesNotMatch(lastUser, /permintaan: oke ganti port/);
    assert.ok(built.some((m) => getTranscriptTurnId(m) === "NEW"), "penanda ikut ke salinan pesan");
  } finally {
    invalidateMemorySnapshot(sid);
    fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true });
  }
});

test("Mid-Turn Compression: transkrip riwayat dibuang dulu, pesan user giliran aktif tidak ikut diringkas", async () => {
  const history = expandHistoryWithTranscripts(
    [
      { role: "user", content: "giliran lama" },
      {
        role: "assistant",
        content: "jawaban lama",
        transcript: serializeTurnTranscript(turnMessages({ outputSize: 6000 }), { turnId: "H1" })
      }
    ],
    { transcriptMaxChars: 100_000 }
  );
  const currentUser = { role: "user", content: "PERMINTAAN_AKTIF" };
  const messages = [{ role: "system", content: "S" }, ...history, currentUser];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: `c${i}`, content: "x".repeat(600) });
  }
  const startIdx = messages.indexOf(currentUser) + 1;
  const total = estimateMessagesChars(messages);

  // Ambang yang cukup dipenuhi hanya dengan membuang transkrip riwayat
  const sid = `test_tx_mtc_${process.pid}_${Date.now()}`;
  test.after(() => fs.rmSync(path.join(WORKSPACE_BASE, sid), { recursive: true, force: true }));
  const r1 = await maybeCompressMidTurnMessages(messages, { sessionId: sid, thresholdChars: total - 3000, turnStartIdx: startIdx });
  assert.equal(r1.compressed, true);
  assert.equal(r1.compressedUnits, 0);
  assert.ok(r1.droppedHistoryMessages >= 3);
  assert.ok(!messages.some((m) => getTranscriptTurnId(m)), "transkrip riwayat terbuang");
  assert.ok(messages.some((m) => m.content === "jawaban lama"), "jawaban final lama tetap ada");

  // Ambang kecil -> giliran aktif diringkas, tapi pesan user aktif tetap utuh di tempatnya
  const r2 = await maybeCompressMidTurnMessages(messages, {
    sessionId: sid,
    thresholdChars: 2000,
    turnStartIdx: messages.indexOf(currentUser) + 1
  });
  assert.equal(r2.compressed, true);
  assert.ok(r2.compressedUnits > 0);
  assert.ok(messages.includes(currentUser));
  assert.equal(messages[messages.indexOf(currentUser) + 1].role, "user", "ringkasan diletakkan setelah pesan user aktif");
  assert.match(messages[messages.indexOf(currentUser) + 1].content, /KOMPRESI KONTEKS/);
});

// ---------------------------------------------------------------------------
// 3. Ringkasan antar giliran
// ---------------------------------------------------------------------------

test("formatConversationForSummary: kepala+ekor pesan panjang dan langkah tool dari transkrip", () => {
  const longAnswer = "Awal jawaban.\n" + "isi ".repeat(3000) + "\nPenutup: jalankan `npm run dev` di port 3002.";
  const text = formatConversationForSummary([
    { role: "user", content: "benerin server" },
    { role: "assistant", content: longAnswer, transcript: serializeTurnTranscript(turnMessages({ failed: true }), { turnId: "x" }) }
  ]);
  assert.match(text, /^USER: benerin server/);
  assert.match(text, /Awal jawaban\./);
  assert.match(text, /npm run dev` di port 3002\./, "akhir jawaban panjang tidak hilang");
  assert.match(text, /\[Langkah tool yang dijalankan Assistant sebelum jawaban ini\]/);
  assert.match(text, /EADDRINUSE/);
});

test("cutAtLineBoundary memotong di akhir baris, bukan di tengah kata", () => {
  const text = "Bagian A:\n- satu\n- dua\nBagian B:\n- tiga panjang sekali";
  assert.equal(cutAtLineBoundary(text, 40), "Bagian A:\n- satu\n- dua\nBagian B:");
  assert.equal(cutAtLineBoundary("pendek", 40), "pendek");
});

test("anggaran riwayat menyertakan anggaran transkrip dan bisa dimatikan", () => {
  withEnv(CLEAN_ENV, () => {
    budget.resetCalibrations();
    assert.equal(budget.getHistoryBudget("qwen-coder-32k").transcriptMaxChars, Math.floor(32_000 * 3.5 * 0.2));
  });
  withEnv({ ...CLEAN_ENV, TRANSCRIPT_BUDGET_RATIO: "0" }, () => {
    assert.equal(budget.getHistoryBudget("qwen-coder-32k").transcriptMaxChars, 0);
  });
});
