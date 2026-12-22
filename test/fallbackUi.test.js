const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Stub saveBotConfig sebelum load fallbackUi agar pengujian tidak pernah menyentuh PostgreSQL produksi
const dbHelper = require("../dbHelper.js");
const origSaveBotConfig = dbHelper.saveBotConfig;
let savedDbCount = 0;
dbHelper.saveBotConfig = async () => {
  savedDbCount++;
};

const ctx = require("../bot/context");
const {
  OWNER_ID,
  getConfig,
  getModelChain,
  updateConfig,
  upsertProvider,
  setProviderFallbackModels,
  moveProviderOrder,
  reorderProviders,
  clearModelHealthState
} = require("../bot/config");
const {
  openFallbackManager,
  openProviderOrderManager,
  handleFallbackMutationCommand,
  handleProviderOrderCommand,
  handleFallbackCallback,
  analyzeFallbackAddition,
  pendingManagers,
  pendingAdds
} = require("../bot/fallbackUi");

const CONFIG_FILE = path.join(__dirname, "..", "config.json");

function snapshotConfig() {
  const existed = fs.existsSync(CONFIG_FILE);
  const raw = existed ? fs.readFileSync(CONFIG_FILE, "utf-8") : null;
  const mem = JSON.parse(JSON.stringify(getConfig()));
  return { existed, raw, mem };
}

function restoreConfig(snap) {
  clearModelHealthState();
  updateConfig(snap.mem);
  if (snap.existed) {
    fs.writeFileSync(CONFIG_FILE, snap.raw, { encoding: "utf-8", mode: 0o600 });
  } else if (fs.existsSync(CONFIG_FILE)) {
    fs.unlinkSync(CONFIG_FILE);
  }
}

function makeMockBot() {
  const events = { answers: [], sent: [], markups: [], deleted: [] };
  const bot = {
    answerCallbackQuery: async (id, opts) => events.answers.push({ id, opts }),
    editMessageReplyMarkup: async (markup, opts) => events.markups.push({ markup, opts }),
    deleteMessage: async (chatId, messageId) => events.deleted.push({ chatId, messageId }),
    _request: async (method, payload) => {
      events.sent.push({ method, payload });
      return { message_id: 100 + events.sent.length };
    },
    sendMessage: async (chatId, text, opts) => {
      events.sent.push({ method: "sendMessage", chatId, text, opts });
      return { message_id: 100 + events.sent.length };
    }
  };
  return { bot, events };
}

function getLastSentPayload(events) {
  const last = events.sent[events.sent.length - 1];
  if (!last) return null;
  const form = last.payload?.form || {};
  const rich = form.rich_message ? JSON.parse(form.rich_message) : null;
  const markup = form.reply_markup ? JSON.parse(form.reply_markup) : last.opts?.reply_markup || null;
  return { markdown: rich?.markdown || last.text || "", keyboard: markup?.inline_keyboard || [] };
}

test("Fallback UI: append (+1), deteksi duplikat (Tetap Tambah / Skip), & mode timpa (set/off)", async () => {
  const snap = snapshotConfig();
  const prevBot = ctx.bot;
  const { bot, events } = makeMockBot();
  ctx.bot = bot;

  const ownerNum = Number(OWNER_ID) || 123456;
  const fakeMsg = { chat: { id: ownerNum, type: "private" }, from: { id: ownerNum } };

  try {
    updateConfig({ model: "primary-m", fallbackModels: ["def-a", "def-b"], providers: {} });
    upsertProvider("prov1", { baseUrl: "https://p1.example/v1", apiKey: "sk-p1-1234567890" });
    setProviderFallbackModels("prov1", ["p1-m1"]);
    upsertProvider("prov2", { baseUrl: "https://p2.example/v1", apiKey: "sk-p2-1234567890" });
    setProviderFallbackModels("prov2", []);

    // 1. Append (+1) model baru ke Default tidak menimpa yang lama
    await handleFallbackMutationCommand(fakeMsg, "default", null, "def-c");
    assert.deepEqual(getConfig().fallbackModels, ["def-a", "def-b", "def-c"]);

    // 2. Tambah campuran (1 sudah ada di Default + 1 baru) -> muncul pertanyaan duplikat
    const beforeAdds = pendingAdds.size;
    await handleFallbackMutationCommand(fakeMsg, "default", null, "def-a def-d");
    assert.equal(pendingAdds.size, beforeAdds + 1);
    const dupPrompt = getLastSentPayload(events);
    assert.match(dupPrompt.markdown, /Model Sudah Terdaftar/);
    assert.match(dupPrompt.markdown, /def-a/);
    assert.match(dupPrompt.markdown, /Fallback Default #1/);
    const skipBtn = dupPrompt.keyboard[0][1];
    assert.match(skipBtn.callback_data, /^fb:addskip:/);

    // 2a. Pilih Skip Duplikat -> def-d tetap masuk, def-a tetap di posisi #1
    if (OWNER_ID) {
      await handleFallbackCallback({
        id: "q-skip",
        data: skipBtn.callback_data,
        from: { id: ownerNum },
        message: { chat: { id: ownerNum, type: "private" }, message_id: 201 }
      });
      assert.deepEqual(getConfig().fallbackModels, ["def-a", "def-b", "def-c", "def-d"]);
    }

    // 3. Deteksi lintas-provider: tambah p1-m1 ke prov2 -> terdeteksi ada di prov1, Tetap Tambah -> masuk ke prov2
    const analysis = analyzeFallbackAddition("provider", "prov2", ["p1-m1", "p2-new"]);
    assert.equal(analysis.conflicts.length, 1);
    assert.equal(analysis.conflicts[0].sameScope, false);
    assert.match(analysis.conflicts[0].locations[0], /Provider prov1 #1/);
    assert.deepEqual(analysis.fresh, ["p2-new"]);

    await handleFallbackMutationCommand(fakeMsg, "provider", "prov2", "p1-m1 p2-new");
    const crossPrompt = getLastSentPayload(events);
    const keepBtn = crossPrompt.keyboard[0][0];
    assert.match(keepBtn.callback_data, /^fb:addkeep:/);

    if (OWNER_ID) {
      await handleFallbackCallback({
        id: "q-keep",
        data: keepBtn.callback_data,
        from: { id: ownerNum },
        message: { chat: { id: ownerNum, type: "private" }, message_id: 202 }
      });
      assert.deepEqual(getConfig().providers.prov2.models, ["p1-m1", "p2-new"]);
    }

    // 4. Mode timpa eksplisit (`set`) & kosongkan (`off`)
    await handleFallbackMutationCommand(fakeMsg, "default", null, "set x1 x2");
    assert.deepEqual(getConfig().fallbackModels, ["x1", "x2"]);
    await handleFallbackMutationCommand(fakeMsg, "default", null, "off");
    assert.deepEqual(getConfig().fallbackModels, []);
  } finally {
    pendingAdds.clear();
    pendingManagers.clear();
    ctx.bot = prevBot;
    restoreConfig(snap);
  }
});

test("Fallback UI: pilih provider & hapus multi-select via tombol inline ([ ] -> [x] -> Hapus Terpilih)", async () => {
  if (!OWNER_ID) return; // membutuhkan OWNER_ID di .env untuk verifikasi isOwner(query)
  const snap = snapshotConfig();
  const prevBot = ctx.bot;
  const { bot, events } = makeMockBot();
  ctx.bot = bot;

  const ownerNum = Number(OWNER_ID);
  const fakeMsg = { chat: { id: ownerNum, type: "private" }, from: { id: ownerNum } };

  try {
    updateConfig({ model: "primary-m", fallbackModels: ["m1", "m2", "m3"], providers: {} });
    upsertProvider("alpha", { baseUrl: "https://a.example/v1", apiKey: "sk-a-1234567890" });
    setProviderFallbackModels("alpha", ["a1", "a2", "a3"]);
    upsertProvider("beta", { baseUrl: "https://b.example/v1", apiKey: "sk-b-1234567890" });
    setProviderFallbackModels("beta", ["b1"]);

    // 1. Buka `/provider fallback` tanpa argumen -> tampil tombol pilih provider
    await openFallbackManager(fakeMsg, "provider", null);
    const picker = getLastSentPayload(events);
    assert.match(picker.markdown, /Kelola Fallback Provider/);
    const alphaBtn = picker.keyboard[0].find((b) => b.callback_data.endsWith(":alpha"));
    assert.ok(alphaBtn, "Tombol pilih provider alpha harus muncul");

    // 2. Non-owner ditolak
    await handleFallbackCallback({
      id: "q-nonowner",
      data: alphaBtn.callback_data,
      from: { id: ownerNum + 777 },
      message: { chat: { id: ownerNum, type: "private" }, message_id: 300 }
    });
    assert.equal(events.answers[events.answers.length - 1].opts.show_alert, true);

    // 3. Owner pilih provider `alpha` -> muncul daftar model alpha + tombol centang
    await handleFallbackCallback({
      id: "q-pick-alpha",
      data: alphaBtn.callback_data,
      from: { id: ownerNum },
      message: { chat: { id: ownerNum, type: "private" }, message_id: 300 }
    });
    const alphaView = getLastSentPayload(events);
    assert.match(alphaView.markdown, /Fallback Provider: `alpha`/);
    const tog0 = alphaView.keyboard[0][0].callback_data;
    const tog2 = alphaView.keyboard[2][0].callback_data;
    const delData = alphaView.keyboard[3][0].callback_data;

    // 4. Centang model #1 (a1) dan #3 (a3) -> tombol berubah jadi `[x]` & `Hapus Terpilih (2)`
    await handleFallbackCallback({
      id: "q-t0",
      data: tog0,
      from: { id: ownerNum },
      message: { chat: { id: ownerNum, type: "private" }, message_id: 301 }
    });
    await handleFallbackCallback({
      id: "q-t2",
      data: tog2,
      from: { id: ownerNum },
      message: { chat: { id: ownerNum, type: "private" }, message_id: 301 }
    });
    const latestMarkup = events.markups[events.markups.length - 1].markup.inline_keyboard;
    assert.match(latestMarkup[0][0].text, /^\[x\] 1\./);
    assert.match(latestMarkup[1][0].text, /^\[ \] 2\./);
    assert.match(latestMarkup[2][0].text, /^\[x\] 3\./);
    assert.equal(latestMarkup[3][0].text, "Hapus Terpilih (2)");

    // 5. Klik Hapus Terpilih -> tinggal `a2` saja di provider `alpha`
    await handleFallbackCallback({
      id: "q-del",
      data: delData,
      from: { id: ownerNum },
      message: { chat: { id: ownerNum, type: "private" }, message_id: 301 }
    });
    assert.deepEqual(getConfig().providers.alpha.models, ["a2"]);
    const afterDel = getLastSentPayload(events);
    assert.match(afterDel.markdown, /Berhasil menghapus \*\*2 model\*\*/);
    assert.ok(savedDbCount > 0, "Perubahan harus menyimpan ke saveBotConfig");
  } finally {
    pendingAdds.clear();
    pendingManagers.clear();
    ctx.bot = prevBot;
    restoreConfig(snap);
  }
});

test("Provider Order: pindah posisi via /provider move, /provider order, tombol ▲/▼, & sinkron ke getModelChain()", async () => {
  const snap = snapshotConfig();
  const prevBot = ctx.bot;
  const { bot, events } = makeMockBot();
  ctx.bot = bot;

  const ownerNum = Number(OWNER_ID) || 123456;
  const fakeMsg = { chat: { id: ownerNum, type: "private" }, from: { id: ownerNum } };

  try {
    updateConfig({ model: "main-m", fallbackModels: ["def-fb"], providers: {} });
    upsertProvider("p1", { baseUrl: "https://p1.example/v1", apiKey: "sk-p1-1234567890" });
    setProviderFallbackModels("p1", ["m1"]);
    upsertProvider("p2", { baseUrl: "https://p2.example/v1", apiKey: "sk-p2-1234567890" });
    setProviderFallbackModels("p2", ["m2"]);
    upsertProvider("p3", { baseUrl: "https://p3.example/v1", apiKey: "sk-p3-1234567890" });
    setProviderFallbackModels("p3", ["m3"]);

    assert.deepEqual(getModelChain(), ["main-m", "def-fb", "p1:m1", "p2:m2", "p3:m3"]);

    // 1. Pindah prov #3 (p3) ke posisi #1 langsung
    const mv = moveProviderOrder("p3", 1);
    assert.equal(mv.fromOrder, 3);
    assert.equal(mv.toOrder, 1);
    assert.deepEqual(Object.keys(getConfig().providers), ["p3", "p1", "p2"]);
    assert.deepEqual(getModelChain(), ["main-m", "def-fb", "p3:m3", "p1:m1", "p2:m2"]);

    // 2. Susun urutan penuh via reorderProviders (provider tak disebut tetap di belakang)
    reorderProviders(["p2"]);
    assert.deepEqual(Object.keys(getConfig().providers), ["p2", "p3", "p1"]);

    // 3. Perintah teks `/provider move p1 1`
    await handleProviderOrderCommand(fakeMsg, ["p1", "1"]);
    assert.deepEqual(Object.keys(getConfig().providers), ["p1", "p2", "p3"]);

    // 4. Panel tombol ▲ / ▼ interaktif
    await openProviderOrderManager(fakeMsg);
    const panel = getLastSentPayload(events);
    assert.match(panel.markdown, /Urutan Prioritas Provider \(3\)/);
    // Baris p3 (index 2) tombol kolom 1 adalah ▲ (`fb:ordup:<token>:p3`)
    const upP3Btn = panel.keyboard[2][1];
    assert.match(upP3Btn.callback_data, /^fb:ordup:[^:]+:p3$/);

    if (OWNER_ID) {
      await handleFallbackCallback({
        id: "q-ordup",
        data: upP3Btn.callback_data,
        from: { id: ownerNum },
        message: { chat: { id: ownerNum, type: "private" }, message_id: 401 }
      });
      assert.deepEqual(Object.keys(getConfig().providers), ["p1", "p3", "p2"]);
      assert.deepEqual(getModelChain(), ["main-m", "def-fb", "p1:m1", "p3:m3", "p2:m2"]);
    }
  } finally {
    pendingAdds.clear();
    pendingManagers.clear();
    ctx.bot = prevBot;
    dbHelper.saveBotConfig = origSaveBotConfig;
    restoreConfig(snap);
  }
});
