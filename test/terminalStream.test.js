const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  startTerminalStream,
  clearTerminalStreamsForSession,
  isDraftStreaming,
  stripAnsi,
  sanitizeTerminalText,
  formatTerminalMessage,
  parseExitContent
} = require("../bot/terminalStream");

test("stripAnsi: buang warna/kursor, sisakan teks polos", () => {
  assert.equal(stripAnsi("\x1B[32mGet:2 paket\x1B[0m ok"), "Get:2 paket ok");
  assert.equal(stripAnsi("a\x1B[1;31mb\x1B[Kc"), "abc");
  assert.equal(stripAnsi("tanpa escape"), "tanpa escape");
});

test("sanitizeTerminalText: lipat progress-bar \\r per baris", () => {
  const input = "Baris satu\r0%\r50%\r100%\nBaris dua";
  assert.equal(sanitizeTerminalText(input), "100%\nBaris dua");
});

test("sanitizeTerminalText: backtick dinetralkan agar code block utuh", () => {
  assert.ok(!sanitizeTerminalText("echo ```bash```").includes("```"));
});

test("sanitizeTerminalText: ekor dipertahankan saat melebihi batas", () => {
  const out = sanitizeTerminalText("x".repeat(5000) + "EKOR-PENTING", 1000);
  assert.ok(out.length <= 1100);
  assert.ok(out.endsWith("EKOR-PENTING"));
  assert.ok(out.startsWith("…"));
});

test("formatTerminalMessage: status berjalan vs selesai", () => {
  const run = formatTerminalMessage({
    jobId: "bg7",
    command: "apt-get install -y ffmpeg",
    elapsedSec: 34.2,
    tail: "Setting up ffmpeg ...",
    state: "running"
  });
  assert.ok(run.includes("⏳ Terminal — bg7 · apt-get install -y ffmpeg"));
  assert.ok(run.includes("berjalan 34s"));
  assert.ok(run.includes("```\nSetting up ffmpeg ...\n```"));

  const done = formatTerminalMessage({
    jobId: "bg7",
    command: "apt-get install -y ffmpeg",
    elapsedSec: 41,
    tail: "",
    state: "ok",
    exitCode: 0
  });
  assert.ok(done.includes("✅ Terminal — bg7"));
  assert.ok(done.includes("exit 0"));
  assert.ok(!done.includes("```"));

  const gagal = formatTerminalMessage({ jobId: "bg2", command: "x", elapsedSec: 3, tail: "err", state: "failed", exitCode: 1 });
  assert.ok(gagal.includes("❌ Terminal — bg2"));
  assert.ok(gagal.includes("exit 1"));
});

test("parseExitContent: isi file .exit -> angka atau null", () => {
  assert.equal(parseExitContent("0\n"), 0);
  assert.equal(parseExitContent("  127  "), 127);
  assert.equal(parseExitContent(""), null);
  assert.equal(parseExitContent("buat-bukan-angka"), null);
});

test("isDraftStreaming & clearTerminalStreamsForSession: tidak nyangkut permanen setelah /resetsandbox, /clean, atau daemon diam", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-tstream-"));
  const logPath = path.join(tmpDir, "bg901.out");
  const exitPath = path.join(tmpDir, "bg901.exit");
  fs.writeFileSync(logPath, "starting server...\n");

  const chatId = 987654321;
  const sessionId = "987654321";

  try {
    const sess = startTerminalStream("bg901", {
      sessionId,
      chatId,
      logPath,
      exitPath,
      command: "python3 server.py"
    });
    assert.ok(sess);
    assert.equal(isDraftStreaming(chatId), true);

    // 1. Daemon diam lama (>12 detik) -> tidak lagi membungkam stream AI
    sess.lastActivityAt = Date.now() - 20_000;
    assert.equal(isDraftStreaming(chatId), false);

    // 2. Saat aktif lagi lalu /resetsandbox + /clean menghapus file .out/.exit -> auto-lepas (orphan self-heal)
    sess.lastActivityAt = Date.now();
    sess.startedAt = Date.now() - 10_000;
    assert.equal(isDraftStreaming(chatId), true);
    fs.unlinkSync(logPath);
    assert.equal(isDraftStreaming(chatId), false, "Stream yatim tanpa file log/exit wajib otomatis lepas");

    // 3. clearTerminalStreamsForSession langsung melepas lock draft chat
    fs.writeFileSync(logPath, "running...\n");
    const sess2 = startTerminalStream("bg902", {
      sessionId,
      chatId,
      logPath,
      exitPath,
      command: "npm run dev"
    });
    assert.ok(sess2);
    assert.equal(isDraftStreaming(chatId), true);
    const cleared = clearTerminalStreamsForSession(sessionId, { chatId });
    assert.equal(cleared, 1);
    assert.equal(isDraftStreaming(chatId), false);
  } finally {
    clearTerminalStreamsForSession(sessionId, { chatId });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
