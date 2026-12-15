const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");

const {
  getConfig,
  getClient,
  updateConfig,
  upsertProvider,
  setProviderFallbackModels,
  removeProvider,
  listProviders,
  getModelChain,
  clearModelHealthState,
  createChatCompletionWithRetry
} = require("../bot/config");
const { getBotConfig, saveBotConfig, __setQueryForTests } = require("../dbHelper");

const CONFIG_FILE = path.join(__dirname, "..", "config.json");

function snapshotConfigFile() {
  const existed = fs.existsSync(CONFIG_FILE);
  const raw = existed ? fs.readFileSync(CONFIG_FILE, "utf-8") : null;
  const mem = JSON.parse(JSON.stringify(getConfig()));
  return { existed, raw, mem };
}

function restoreConfigFile(snap) {
  clearModelHealthState();
  updateConfig(snap.mem);
  if (snap.existed) {
    fs.writeFileSync(CONFIG_FILE, snap.raw, { encoding: "utf-8", mode: 0o600 });
  } else if (fs.existsSync(CONFIG_FILE)) {
    fs.unlinkSync(CONFIG_FILE);
  }
}

test("1. Default terpisah dari Provider Cadangan: mulai 0 provider, /provider add tak ubah Default, & urutan chain tepat", () => {
  const snap = snapshotConfigFile();
  try {
    updateConfig({
      baseUrl: "https://default.example/v1",
      apiKey: "key_default_000",
      model: "main-default",
      fallbackModels: ["fb-def-1", "fb-def-2"],
      providers: {}
    });

    // Sebelum tambah provider -> tepat 0 provider cadangan
    assert.equal(listProviders().length, 0);
    assert.deepEqual(getModelChain(), ["main-default", "fb-def-1", "fb-def-2"]);

    // Tambah Provider #1 & #2 -> TIDAK mengubah baseUrl/apiKey Default!
    upsertProvider("deepseek", {
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "sk-ds-111",
      apiMode: "anthropic_messages"
    });
    upsertProvider("openrouter", {
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-222"
    });

    assert.equal(getConfig().baseUrl, "https://default.example/v1");
    assert.equal(getConfig().apiKey, "key_default_000");
    assert.equal(listProviders().length, 2);
    assert.equal(listProviders()[0].name, "deepseek");
    assert.equal(listProviders()[0].order, 1);
    assert.equal(listProviders()[1].name, "openrouter");
    assert.equal(listProviders()[1].order, 2);

    // Nama `default` tidak boleh dipakai sebagai nama provider cadangan
    assert.throws(() => upsertProvider("default", { baseUrl: "https://x.test", apiKey: "k" }), /tidak valid/i);

    // Atur model fallback per provider
    setProviderFallbackModels("deepseek", "deepseek-chat deepseek-reasoner");
    setProviderFallbackModels("openrouter", "anthropic/claude-sonnet-4");

    // Urutan chain: Utama Default -> Fallback Default -> Provider #1 -> Provider #2
    assert.deepEqual(getModelChain(), [
      "main-default",
      "fb-def-1",
      "fb-def-2",
      "deepseek:deepseek-chat",
      "deepseek:deepseek-reasoner",
      "openrouter:anthropic/claude-sonnet-4"
    ]);

    // Hapus provider cadangan
    removeProvider("deepseek");
    assert.equal(listProviders().length, 1);
    assert.deepEqual(getModelChain(), ["main-default", "fb-def-1", "fb-def-2", "openrouter:anthropic/claude-sonnet-4"]);
  } finally {
    restoreConfigFile(snap);
  }
});

test("2. Kaskade HTTP 3-Tahap: Default Utama -> Fallback Default -> Provider #1 -> Provider #2 (sukses dengan URL & Key masing-masing)", async () => {
  const snap = snapshotConfigFile();
  const hitsDefault = [];
  const hitsProv1 = [];
  const hitsProv2 = [];

  const mkErrServer = (bucket, status, msg) =>
    http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bucket.push({ auth: req.headers.authorization, body: JSON.parse(body || "{}") });
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: msg } }));
      });
    });

  const serverDefault = mkErrServer(hitsDefault, 503, "Default overloaded");
  const serverProv1 = mkErrServer(hitsProv1, 401, "Prov1 key expired");
  const serverProv2 = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      hitsProv2.push({ auth: req.headers.authorization, body: parsed });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_prov2",
          object: "chat.completion",
          model: parsed.model,
          choices: [{ index: 0, message: { role: "assistant", content: "Berhasil dari Provider #2!" }, finish_reason: "stop" }]
        })
      );
    });
  });

  await Promise.all([
    new Promise((r) => serverDefault.listen(0, "127.0.0.1", r)),
    new Promise((r) => serverProv1.listen(0, "127.0.0.1", r)),
    new Promise((r) => serverProv2.listen(0, "127.0.0.1", r))
  ]);

  const urlDef = `http://127.0.0.1:${serverDefault.address().port}/v1`;
  const urlP1 = `http://127.0.0.1:${serverProv1.address().port}/v1`;
  const urlP2 = `http://127.0.0.1:${serverProv2.address().port}/v1`;

  try {
    clearModelHealthState();
    updateConfig({
      baseUrl: urlDef,
      apiKey: "key_default",
      apiMode: "chat_completions",
      model: "def-main",
      fallbackModels: ["def-fb1"],
      providers: {}
    });
    upsertProvider("prov1", {
      baseUrl: urlP1,
      apiKey: "key_prov1",
      apiMode: "chat_completions",
      models: ["p1-m1"]
    });
    upsertProvider("prov2", {
      baseUrl: urlP2,
      apiKey: "key_prov2",
      apiMode: "chat_completions",
      models: ["p2-m1"]
    });

    const res = await createChatCompletionWithRetry(
      getClient(),
      {
        model: "def-main",
        messages: [{ role: "user", content: "Tes kaskade 3 tahap" }],
        stream: false
      },
      { maxAttempts: 1, baseDelayMs: 5, label: "Test3Stage" }
    );

    // 1. Default dicoba dulu (utama + fallback default) dengan key_default
    assert.deepEqual(
      hitsDefault.map((h) => [h.auth, h.body.model]),
      [
        ["Bearer key_default", "def-main"],
        ["Bearer key_default", "def-fb1"]
      ]
    );
    // 2. Setelah semua Default gagal -> lanjut Provider #1 dengan key_prov1
    assert.deepEqual(
      hitsProv1.map((h) => [h.auth, h.body.model]),
      [["Bearer key_prov1", "p1-m1"]]
    );
    // 3. Setelah Provider #1 gagal -> lanjut Provider #2 dengan key_prov2 dan sukses!
    assert.deepEqual(
      hitsProv2.map((h) => [h.auth, h.body.model]),
      [["Bearer key_prov2", "p2-m1"]]
    );

    assert.equal(res._usedModel, "prov2:p2-m1");
    assert.equal(res._usedProvider, "prov2");
    assert.equal(res.choices[0].message.content, "Berhasil dari Provider #2!");
  } finally {
    await Promise.all([
      new Promise((r) => serverDefault.close(r)),
      new Promise((r) => serverProv1.close(r)),
      new Promise((r) => serverProv2.close(r))
    ]);
    restoreConfigFile(snap);
  }
});

test("3. Persistensi PostgreSQL menyimpan & membaca providers beserta daftar model fallback masing-masing", async () => {
  let savedRow = null;
  __setQueryForTests(async (sql, params) => {
    if (/INSERT INTO bot_config/i.test(sql)) {
      savedRow = {
        model: params[0],
        base_url: params[1],
        api_key: params[2],
        fallback_models: params[3],
        api_mode: params[4],
        reasoning_effort: params[5],
        active_provider: params[6],
        providers_json: params[7],
        updated_at: params[8]
      };
      return { rows: [] };
    }
    if (/SELECT .* FROM bot_config/i.test(sql)) {
      return { rows: savedRow ? [savedRow] : [] };
    }
    return { rows: [] };
  });

  try {
    await saveBotConfig({
      model: "main-default",
      baseUrl: "https://default.example/v1",
      apiKey: "key_default",
      fallbackModels: ["fb-def-1"],
      apiMode: "auto",
      reasoningEffort: "auto",
      providers: {
        deepseek: {
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds-test",
          apiMode: "anthropic_messages",
          reasoningEffort: "auto",
          models: ["deepseek-chat", "deepseek-reasoner"]
        }
      }
    });

    const loaded = await getBotConfig();
    assert.equal(loaded.model, "main-default");
    assert.equal(loaded.fallbackModels, "fb-def-1");
    assert.deepEqual(loaded.providers.deepseek.models, ["deepseek-chat", "deepseek-reasoner"]);
    assert.equal(loaded.providers.deepseek.apiKey, "sk-ds-test");
  } finally {
    __setQueryForTests(null);
  }
});
