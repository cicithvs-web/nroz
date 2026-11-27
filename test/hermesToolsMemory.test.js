const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { executeTool } = require("../agentTools");
const { WORKSPACE_BASE, getInjectedMemoryContext, invalidateMemorySnapshot } = require("../workspaceMemoryManager");
const { maybeCompressMidTurnMessages } = require("../bot/midTurnCompressor");

test("apply_patch V4A: Update, Add, Move, Delete multi-file secara atomik + integrasi penuh workspace_undo", async () => {
  const sid = `test_v4a_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const ctx = { sessionId: sid };

  try {
    await executeTool(
      "file_write",
      {
        path: "src/server.js",
        content: [
          "const express = require('express');",
          "function start() {",
          "    const port = 3000;",
          "    console.log('Listening on', port);",
          "}",
          "module.exports = { start };"
        ].join("\n")
      },
      ctx
    );
    await executeTool("file_write", { path: "src/legacy.js", content: "// hapus aku\n" }, ctx);
    await executeTool("file_write", { path: "src/oldUtil.js", content: "exports.add = (a, b) => a + b;\n" }, ctx);

    // 1. Jika salah satu hunk gagal, SELURUH patch dibatalkan (0 perubahan di disk!)
    const failedPatch = await executeTool(
      "apply_patch",
      {
        patch: [
          "*** Begin Patch",
          "*** Add File: src/newConfig.js",
          "+module.exports = { env: 'prod' };",
          "*** Update File: src/server.js",
          "@@",
          "-baris_yang_tidak_pernah_ada();",
          "+diganti();",
          "*** End Patch"
        ].join("\n")
      },
      ctx
    );
    assert.match(failedPatch, /Patch dibatalkan total \(0 file berubah di disk\)/);
    assert.equal(fs.existsSync(path.join(ws, "src/newConfig.js")), false, "Add File ikut dibatalkan saat hunk lain gagal");

    // 2. Multi-file patch sukses (Update dengan fuzzy-indent + Add + Delete + Move sekaligus!)
    const okPatch = await executeTool(
      "apply_patch",
      {
        patch: [
          "*** Begin Patch",
          "*** Update File: src/server.js",
          "@@ function start @@",
          "  const port = 3000;",
          "-  console.log('Listening on', port);",
          "+  console.log(`Server ready on port ${port}`);",
          "*** Add File: src/config.json",
          '+{"port": 8080, "ok": true}',
          "*** Delete File: src/legacy.js",
          "*** Move File: src/oldUtil.js -> src/mathUtil.js",
          "*** End Patch"
        ].join("\n")
      },
      ctx
    );
    assert.match(okPatch, /^✅ Patch V4A berhasil diterapkan/);
    assert.match(fs.readFileSync(path.join(ws, "src/server.js"), "utf-8"), /    console\.log\(`Server ready on port \$\{port\}`\);/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, "src/config.json"), "utf-8")).port, 8080);
    assert.equal(fs.existsSync(path.join(ws, "src/legacy.js")), false);
    assert.equal(fs.existsSync(path.join(ws, "src/oldUtil.js")), false);
    assert.equal(fs.existsSync(path.join(ws, "src/mathUtil.js")), true);

    // 3. Satu langkah workspace_undo membatalkan SELURUH transaksi multi-file apply_patch!
    const undoRes = await executeTool("workspace_undo", { steps: 1 }, ctx);
    assert.match(undoRes, /^⏪ Berhasil membatalkan perubahan/);
    assert.match(fs.readFileSync(path.join(ws, "src/server.js"), "utf-8"), /Listening on/);
    assert.equal(fs.existsSync(path.join(ws, "src/config.json")), false);
    assert.equal(fs.existsSync(path.join(ws, "src/legacy.js")), true);
    assert.equal(fs.existsSync(path.join(ws, "src/oldUtil.js")), true);
    assert.equal(fs.existsSync(path.join(ws, "src/mathUtil.js")), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Read-Before-Overwrite Guard, file_read mode tail, file_list tree depth, code_search context_lines, & TSX linter", async () => {
  const sid = `test_guards_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const ctx = { sessionId: sid };

  try {
    fs.mkdirSync(path.join(ws, "app/components"), { recursive: true });
    // Simulasi file besar milik user / hasil git clone yang belum pernah dibaca oleh AI
    const preExisting = Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = "${"x".repeat(10)}";`).join("\n");
    fs.writeFileSync(path.join(ws, "app/existing.ts"), preExisting, "utf-8");

    // 1. Menimpa buta tanpa file_read wajib ditolak!
    const blocked = await executeTool("file_write", { path: "app/existing.ts", content: "// pendek" }, ctx);
    assert.match(blocked, /Proteksi Anti-Timpa Buta/);
    assert.equal(fs.readFileSync(path.join(ws, "app/existing.ts"), "utf-8"), preExisting);

    // 2. Setelah file_read (termasuk mode tail), file dikenal oleh sesi
    const tailOut = await executeTool("file_read", { path: "app/existing.ts", tail: 5 }, ctx);
    assert.match(tailOut, /baris 36-40 dari total 40 baris/);
    assert.match(tailOut, /40 \| export const line_40/);

    // 3. Simulasi file dimodifikasi dari luar (misal oleh script shell) setelah dibaca -> Stale Guard aktif!
    fs.writeFileSync(path.join(ws, "app/existing.ts"), preExisting + "\n// diubah proses luar\n", "utf-8");
    const staleBlocked = await executeTool("file_write", { path: "app/existing.ts", content: "// timpa" }, ctx);
    assert.match(staleBlocked, /Proteksi File Stale/);

    // Dengan overwrite: true eksplisit, diizinkan
    const forced = await executeTool("file_write", { path: "app/existing.ts", content: "export const ok = 1;\n", overwrite: true }, ctx);
    assert.match(forced, /^✅/);

    // 4. Instant Syntax Linter untuk TypeScript / TSX (Remotion React component)
    const brokenTsx = await executeTool(
      "file_write",
      { path: "app/components/VideoScene.tsx", content: "export const Scene = () => {\n  return <div><span>belum ditutup</div>;\n};\n" },
      ctx
    );
    assert.match(brokenTsx, /Peringatan Sintaks TSX/);

    const validTsx = await executeTool(
      "file_write",
      {
        path: "app/components/VideoScene.tsx",
        content: "export const Scene = ({ title }: { title: string }) => {\n  const fps = 30;\n  return <div>{title} - {fps}</div>;\n};\n"
      },
      ctx
    );
    assert.doesNotMatch(validTsx, /Peringatan Sintaks/);

    // 5. file_list rekursif dengan depth=3 & filter pattern
    const treeOut = await executeTool("file_list", { path: "app", depth: 3 }, ctx);
    assert.match(treeOut, /components\//);
    assert.match(treeOut, /VideoScene\.tsx/);

    // 6. code_search dengan context_lines & output_mode="files_only"
    const ctxSearch = await executeTool("code_search", { query: "const fps", path: "app", context_lines: 1 }, ctx);
    assert.match(ctxSearch, />    2 \|   const fps = 30;/);
    assert.match(ctxSearch, /3 \|   return <div>/);

    const filesOnly = await executeTool("code_search", { query: "fps", path: "app", output_mode: "files_only" }, ctx);
    assert.match(filesOnly, /\/workspace\/app\/components\/VideoScene\.tsx/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Memori Hybrid Sesi (TANPA USER.md), Frozen Snapshot, todo_list, & Mid-Turn Context Compression", async () => {
  const sid = `test_mem_todo_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const ctx = { sessionId: sid };

  try {
    // 1. Pastikan target='user' DITOLAK (tidak ada USER.md global sesuai pilihan user)
    const rejectedUser = await executeTool("memory", { target: "user", action: "add", content: "x" }, ctx);
    assert.match(rejectedUser, /tidak valid/);
    assert.equal(fs.existsSync(path.join(ws, ".memory/USER.md")), false);

    // 2. Operasi memory add + patch + decisions batch di .memory/ sesi
    const addNote = await executeTool(
      "memory",
      {
        operations: [
          { target: "notes", action: "add", content: "Backend berjalan di port 4000 memakai Fastify" },
          { target: "decisions", action: "add", content: "Pakai PostgreSQL 16 untuk database utama", category: "Database" }
        ]
      },
      ctx
    );
    assert.match(addNote, /2 operasi berhasil/);

    // Ambil Frozen Snapshot pertama
    invalidateMemorySnapshot(sid);
    const snap1 = getInjectedMemoryContext(sid, { useFrozenSnapshot: true });
    assert.match(snap1, /port 4000 memakai Fastify/);
    assert.match(snap1, /Pakai PostgreSQL 16/);

    // Patch catatan di tengah giliran -> disk berubah, tapi Frozen Snapshot tetap identik sampai giliran selesai!
    const patchNote = await executeTool(
      "memory",
      { target: "notes", action: "patch", old_text: "port 4000", content: "port 5050" },
      ctx
    );
    assert.match(patchNote, /^✅/);
    const snapMidTurn = getInjectedMemoryContext(sid, { useFrozenSnapshot: true });
    assert.equal(snapMidTurn, snap1, "Frozen Snapshot menjaga prompt cache tetap identik di tengah giliran");

    // Setelah invalidate di akhir giliran, snapshot memuat nilai terbaru
    invalidateMemorySnapshot(sid);
    const snapNextTurn = getInjectedMemoryContext(sid, { useFrozenSnapshot: true });
    assert.match(snapNextTurn, /port 5050 memakai Fastify/);

    // 3. todo_list create + merge + preservasi melintasi Mid-Turn Context Compression
    await executeTool(
      "todo_list",
      {
        todos: [
          { id: "db", content: "Buat skema tabel users", status: "completed" },
          { id: "api", content: "Implementasi endpoint /auth/login", status: "in_progress" },
          { id: "ui", content: "Integrasi form login React", status: "pending" }
        ]
      },
      ctx
    );
    await executeTool("todo_list", { merge: true, todos: [{ id: "api", status: "completed" }, { id: "ui", status: "in_progress" }] }, ctx);

    // Simulasi pesan giliran panjang yang melebihi threshold kompresi
    const messages = [
      { role: "system", content: "System statis" },
      { role: "user", content: "Bangun fitur login lengkap" }
    ];
    for (let i = 1; i <= 10; i++) {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "file_read", arguments: `{"path":"f${i}.ts"}` } }]
      });
      messages.push({
        role: "tool",
        tool_call_id: `call_${i}`,
        content: `Isi file panjang ke-${i}: ` + "A".repeat(400)
      });
    }

    const comp = await maybeCompressMidTurnMessages(messages, {
      sessionId: sid,
      thresholdChars: 2000,
      keepRecentGroups: 3
    });
    assert.equal(comp.compressed, true);
    assert.equal(messages[0].role, "system", "System prompt di indeks 0 tetap utuh");
    assert.ok(
      messages.some((m) => typeof m.content === "string" && m.content.includes("Integrasi form login React")),
      "Daftar todo_list aktif otomatis disuntikkan kembali pasca-kompresi konteks!"
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
