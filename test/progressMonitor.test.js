const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");

const {
  formatDuration,
  collectSessionProgressSnapshot,
  buildLiveHeartbeatStatus,
  formatInstantStatusReport,
  generateReadOnlyProgressSummary,
  createTurnProgressMonitor
} = require("../bot/progressMonitor");
const {
  getConfig,
  getClient,
  updateConfig,
  upsertProvider,
  clearModelHealthState
} = require("../bot/config");
const { executeTool } = require("../agentTools");
const { getBackgroundJobSnapshots } = require("../tools/shell");
const { WORKSPACE_BASE } = require("../workspaceMemoryManager");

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

test("1. Lapis 1 & 2: Heartbeat status 0-token, redaksi secret, /status aktif & idle, & snapshot job tidak menggeser cursor job_output", async () => {
  assert.equal(formatDuration(42), "42d");
  assert.equal(formatDuration(700), "11m 40d");
  assert.equal(formatDuration(3720), "1j 2m");

  const sid = `test_prog_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);

  try {
    fs.mkdirSync(path.join(ws, "work"), { recursive: true });
    const bgStart = await executeTool(
      "bash",
      {
        description: "Tes file hmm.js",
        command: `node -e 'console.log("RUNNING hmm.js token=sk-proj-abc1234567890123456789012345"); setInterval(() => {}, 1000)'`,
        run_in_background: true,
        _localExecForTest: true
      },
      { sessionId: sid }
    );
    const bgId = bgStart.match(/\b(bg\d+)\b/)[1];
    await new Promise((r) => setTimeout(r, 250));

    // Read-only snapshot melihat log terakhir TANPA menggeser cursor consuming `job_output`!
    const jobs = getBackgroundJobSnapshots(sid);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].id, bgId);
    assert.equal(jobs[0].running, true);
    assert.match(jobs[0].tailLines.join("\n"), /RUNNING hmm\.js/);

    const turnState = {
      startedAt: Date.now() - 705_000,
      phase: "tool",
      phaseLabel: `menunggu output ${bgId}`,
      phaseStartedAt: Date.now() - 700_000,
      activeToolName: "job_output",
      activeToolJobId: bgId,
      model: "deepseek-v4.1",
      round: 4,
      userRequest: "Debug test hmm.js sampai lulus semua",
      steps: [{ n: 1, ok: true, desc: "membaca hmm.js", result: "42 baris" }],
      lastNarratorSummary: "Lagi nunggu job tes hmm.js yang sudah jalan 11 menit."
    };

    const snap = collectSessionProgressSnapshot(sid, turnState);
    const hb = buildLiveHeartbeatStatus(snap);
    assert.match(hb, /menunggu output bg\d+/);
    assert.match(hb, /11m 4\dd/);
    assert.match(hb, /💬 Lagi nunggu job tes hmm\.js/);
    assert.match(hb, /RUNNING hmm\.js/);
    assert.doesNotMatch(hb, /sk-proj-abc123456/, "API key di log tail wajib disensor oleh secretRedactor");

    const activeReport = formatInstantStatusReport(snap);
    assert.match(activeReport, /Nroz Agent AKTIF/);
    assert.match(activeReport, /Langkah Terakhir/);
    assert.match(activeReport, new RegExp(`Background Job Aktif \\(1\\)`));
    assert.match(activeReport, new RegExp(bgId));

    const idleReport = formatInstantStatusReport(collectSessionProgressSnapshot(sid, null));
    assert.match(idleReport, /sedang idle/);
    assert.match(idleReport, new RegExp(bgId));

    // Pastikan `job_output` tetap menerima byte awal karena snapshot bersifat 100% read-only
    const firstJobRead = await executeTool("job_output", { job_id: bgId }, { sessionId: sid });
    assert.match(firstJobRead, /RUNNING hmm\.js/);

    await executeTool("job_kill", { job_id: bgId }, { sessionId: sid });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("2. Lapis 3: Read-Only AI Progress Narrator memakai kaskade Default -> Provider #1 tanpa tools & refresh draft otomatis", async () => {
  const snapCfg = snapshotConfigFile();
  const seenDefault = [];
  const seenProv1 = [];

  const serverDefault = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seenDefault.push(JSON.parse(body || "{}"));
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Default busy" } }));
    });
  });

  const serverProv1 = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      seenProv1.push({ auth: req.headers.authorization, body: parsed });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "narr_1",
          object: "chat.completion",
          model: parsed.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Lagi nunggu bg103 (jalan 11 menit) buat tes file hmm.js, masih aktif kok."
              },
              finish_reason: "stop"
            }
          ]
        })
      );
    });
  });

  await Promise.all([
    new Promise((r) => serverDefault.listen(0, "127.0.0.1", r)),
    new Promise((r) => serverProv1.listen(0, "127.0.0.1", r))
  ]);

  try {
    clearModelHealthState();
    updateConfig({
      baseUrl: `http://127.0.0.1:${serverDefault.address().port}/v1`,
      apiKey: "key_def_narr",
      apiMode: "chat_completions",
      model: "def-model",
      fallbackModels: [],
      providers: {}
    });
    upsertProvider("backup1", {
      baseUrl: `http://127.0.0.1:${serverProv1.address().port}/v1`,
      apiKey: "key_backup1_narr",
      apiMode: "chat_completions",
      models: ["backup-fast"]
    });

    const turnState = {
      cancelled: false,
      finishing: false,
      startedAt: Date.now() - 120_000,
      phase: "tool",
      phaseLabel: "menunggu bg103",
      phaseStartedAt: Date.now() - 60_000,
      activeToolName: "job_output",
      activeToolJobId: "bg103",
      lastStreamChunkAt: 0,
      model: "def-model",
      round: 3,
      userRequest: "Tes file hmm.js",
      steps: [{ n: 1, ok: true, desc: "jalankan npm test hmm.js", result: "dipromosikan ke bg103" }],
      lastNarratorSummary: "",
      lastNarratorAt: 0
    };

    const draftPushes = [];
    const monitor = createTurnProgressMonitor({
      sessionId: "narr_sid",
      turnState,
      isPrivate: true,
      client: getClient(),
      getJobsFn: () => [
        {
          id: "bg103",
          command: "node hmm.js",
          description: "Tes hmm.js",
          running: true,
          elapsedSec: 700,
          tailLines: ["running suite 3/4..."]
        }
      ],
      onHeartbeatDraft: async (txt) => {
        draftPushes.push(txt);
      },
      heartbeatMs: 60_000,
      narratorEnabled: true,
      narratorStartMs: 10,
      narratorIntervalMs: 10
    });

    try {
      await monitor.tick();
    } finally {
      monitor.stop();
    }

    // 1. Default dicoba dulu, gagal 503 -> otomatis fallback ke Provider #1 (`backup1:backup-fast`)
    assert.ok(seenDefault.length >= 1);
    assert.equal(seenProv1.length, 1);
    assert.equal(seenProv1[0].auth, "Bearer key_backup1_narr");
    assert.equal(seenProv1[0].body.model, "backup-fast");
    // 2. 100% Read-Only: TIDAK ada parameter `tools` dikirim ke narrator!
    assert.equal(seenProv1[0].body.tools, undefined);

    // 3. Summary tersimpan di turnState & langsung me-refresh draft live!
    assert.match(turnState.lastNarratorSummary, /bg103.*hmm\.js/);
    assert.ok(draftPushes.length >= 2, "Harus push heartbeat awal + refresh setelah narrator selesai");
    assert.match(draftPushes[draftPushes.length - 1], /💬 Lagi nunggu bg103/);

    // 4. Direct on-demand call (untuk `/status ai`) juga bekerja bersih
    const directRes = await generateReadOnlyProgressSummary(
      collectSessionProgressSnapshot("narr_sid", turnState, { getJobsFn: () => [] }),
      { client: getClient(), model: "def-model" }
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.usedProvider, "backup1");
  } finally {
    await Promise.all([
      new Promise((r) => serverDefault.close(r)),
      new Promise((r) => serverProv1.close(r))
    ]);
    restoreConfigFile(snapCfg);
  }
});
