/**
 * test/coreStability.test.js — Pengujian perbaikan stabilitas inti (files, shell, processSession)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { toolFileRead, toolFileWrite, toolFileEdit, toolApplyPatch } = require("../tools/files");
const { toolProcessSession, killAllPtySessions } = require("../tools/processSession");

const TEST_SID = `test_stab_${process.pid}_${Date.now()}`;
const WS_DIR = path.join(__dirname, "..", "workspace", TEST_SID);

test.after(() => {
  killAllPtySessions();
  fs.rmSync(WS_DIR, { recursive: true, force: true });
});

test("file_edit: menolak target ambigu (>1 kecocokan) kecuali replace_all=true", async () => {
  await toolFileWrite({
    path: "/workspace/work/dup.js",
    content: "function a() {\n  return null;\n}\nfunction b() {\n  return null;\n}\n",
    overwrite: true,
    sessionId: TEST_SID
  });

  // Tanpa replace_all -> WAJIB ditolak sebagai ambigu
  const ambig = await toolFileEdit({
    path: "/workspace/work/dup.js",
    target: "return null;",
    replacement: "return 42;",
    sessionId: TEST_SID
  });
  assert.match(ambig, /ambigu/i);

  // Isi file tidak berubah
  const afterFail = fs.readFileSync(path.join(WS_DIR, "work", "dup.js"), "utf-8");
  assert.equal(afterFail.includes("return 42;"), false);

  // Dengan replace_all: true -> baru mengganti semua
  const okAll = await toolFileEdit({
    path: "/workspace/work/dup.js",
    target: "return null;",
    replacement: "return 42;",
    replace_all: true,
    sessionId: TEST_SID
  });
  assert.match(okAll, /^✅/);
  const afterOk = fs.readFileSync(path.join(WS_DIR, "work", "dup.js"), "utf-8");
  assert.equal(afterOk.split("return 42;").length - 1, 2);
});

test("file_edit: mempertahankan CRLF (\\r\\n) pada file Windows tanpa mixed line endings", async () => {
  await toolFileWrite({
    path: "/workspace/work/win.txt",
    content: "line1\r\noldA\r\noldB\r\nline4\r\n",
    overwrite: true,
    sessionId: TEST_SID
  });

  const res = await toolFileEdit({
    path: "/workspace/work/win.txt",
    target: "oldA\noldB",
    replacement: "newA\nnewB",
    sessionId: TEST_SID
  });
  assert.match(res, /^✅/);

  const raw = fs.readFileSync(path.join(WS_DIR, "work", "win.txt"), "utf-8");
  assert.equal(raw, "line1\r\nnewA\r\nnewB\r\nline4\r\n");
});

test("file_read: menolak file biner (null byte) agar tidak merusak context window", async () => {
  const binPath = path.join(WS_DIR, "work", "sample.png");
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));

  const res = await toolFileRead({ path: "/workspace/work/sample.png", sessionId: TEST_SID });
  assert.match(res, /file biner/i);
  assert.match(res, /vision_analyze/);
});

test("file_edit & apply_patch: menolak edit jika file berubah di disk (Stale File Guard)", async () => {
  const filePath = path.join(WS_DIR, "work", "stale.js");
  await toolFileWrite({
    path: "/workspace/work/stale.js",
    content: "const v = 1;\n",
    overwrite: true,
    sessionId: TEST_SID
  });

  // Baca dulu agar terdaftar di fileStateRegistry
  const readRes = await toolFileRead({ path: "/workspace/work/stale.js", sessionId: TEST_SID });
  assert.match(readRes, /const v = 1;/);

  // Simulasikan proses eksternal mengubah file di disk
  fs.writeFileSync(filePath, "const v = 999;\n// modified externally\n");

  const editRes = await toolFileEdit({
    path: "/workspace/work/stale.js",
    target: "const v = 999;",
    replacement: "const v = 2;",
    sessionId: TEST_SID
  });
  assert.match(editRes, /Proteksi File Stale/);

  const patchRes = await toolApplyPatch({
    patch: [
      "*** Begin Patch",
      "*** Update File: /workspace/work/stale.js",
      "@@",
      "-const v = 999;",
      "+const v = 2;",
      "*** End Patch"
    ].join("\n"),
    sessionId: TEST_SID
  });
  assert.match(patchRes, /Proteksi File Stale/);

  // Setelah baca ulang, edit kembali diizinkan
  await toolFileRead({ path: "/workspace/work/stale.js", sessionId: TEST_SID });
  const okRes = await toolFileEdit({
    path: "/workspace/work/stale.js",
    target: "const v = 999;",
    replacement: "const v = 2;",
    sessionId: TEST_SID
  });
  assert.match(okRes, /^✅/);
});

test("process_session: membatasi jumlah PTY aktif per sesi & killAllPtySessions membersihkan rapi", async () => {
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const out = await toolProcessSession({
      action: "start",
      command: "sleep 30",
      yield_ms: 80,
      sessionId: TEST_SID,
      _localExecForTest: true
    });
    const m = out.match(/pty\d+/);
    assert.ok(m, `expected pty id in: ${out}`);
    ids.push(m[0]);
  }

  // Sesi ke-6 harus ditolak oleh batas MAX_ACTIVE_PTY_PER_SESSION=5
  const blocked = await toolProcessSession({
    action: "start",
    command: "sleep 30",
    yield_ms: 80,
    sessionId: TEST_SID,
    _localExecForTest: true
  });
  assert.match(blocked, /Batas maksimal 5 sesi PTY aktif/);

  killAllPtySessions();
  const listAfter = await toolProcessSession({ action: "list", sessionId: TEST_SID });
  assert.match(listAfter, /Tidak ada sesi terminal interaktif/);
});

const { redactSecrets } = require("../lib/secretRedactor");

test("secretRedactor: menyensor API key, BOT_TOKEN, DB URL, & private key PEM", () => {
  const raw = [
    "BOT_TOKEN=123456789:AAH1234567890abcdefghijklmnopqrstuvwxyz",
    "OPENAI=sk-proj-abc1234567890123456789012345",
    "DATABASE_URL=postgres://nroz:rahasiaSuper99@127.0.0.1:5432/nroz",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb"
  ].join("\n");
  const clean = redactSecrets(raw, { force: true });
  assert.doesNotMatch(clean, /AAH1234567890/);
  assert.doesNotMatch(clean, /sk-proj-abc/);
  assert.doesNotMatch(clean, /rahasiaSuper99/);
  assert.doesNotMatch(clean, /eyJhbGciOiJIUzI1Ni/);
  assert.match(clean, /\[REDACTED/);
});
