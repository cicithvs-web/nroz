const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { WORKSPACE_BASE } = require("../workspaceMemoryManager");
const {
  executeTool,
  getAllToolDefinitions,
  describeToolCall,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS
} = require("../agentTools");
const { clearActivatedBuiltinToolsForSession } = require("../tools/definitions");
const { buildMessagesWithSystem } = require("../bot/prompt");
const { scopeToolArgsToWorktree } = require("../subagentManager");

test("1. DSH File Suite: read (XML envelope, 1: numbering, offset/limit, 2000-char line cap), write, edit, apply_patch({ input }), & undo", async () => {
  const sid = `test_dsh_fs_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);

  try {
    fs.mkdirSync(path.join(ws, "work"), { recursive: true });

    // a) write membuat file baru + syntax check
    const lines = ["const alpha = 1;", "const beta = 2;", "const gamma = 3;", "const delta = 4;", `const longStr = "${"x".repeat(2150)}";`];
    const wRes = await executeTool(
      "write",
      { file_path: "/workspace/work/calc.js", content: lines.join("\n") },
      { sessionId: sid }
    );
    assert.match(wRes, /<path>\/workspace\/work\/calc\.js<\/path>/);
    assert.match(wRes, /Created file/);

    // b) read XML envelope + pagination + pemotongan baris > 2000 karakter
    const rPage = await executeTool(
      "read",
      { file_path: "/workspace/work/calc.js", offset: 2, limit: 2 },
      { sessionId: sid }
    );
    assert.match(rPage, /<path>\/workspace\/work\/calc\.js<\/path>/);
    assert.match(rPage, /<type>file<\/type>/);
    assert.match(rPage, /2: const beta = 2;\n3: const gamma = 3;/);
    assert.match(rPage, /Showing lines 2-3 of 5\. Use offset=4 to continue\./);

    const rTail = await executeTool(
      "read",
      { file_path: "/workspace/work/calc.js", offset: 5, limit: 5 },
      { sessionId: sid }
    );
    assert.match(rTail, /5: const longStr = "x+\.\.\. \(line truncated to 2000 chars\)/);
    assert.match(rTail, /\(End of file - total 5 lines\)/);

    const rOutRange = await executeTool(
      "read",
      { file_path: "/workspace/work/calc.js", offset: 99 },
      { sessionId: sid }
    );
    assert.match(rOutRange, /out of range/i);

    // read direktori
    const rDir = await executeTool("read", { file_path: "/workspace" }, { sessionId: sid });
    assert.match(rDir, /<type>directory<\/type>/);
    assert.match(rDir, /work\//);

    // c) edit (termasuk auto-strip jika model tak sengaja menyalin prefix '2: ') + replace_all
    const eRes = await executeTool(
      "edit",
      {
        file_path: "/workspace/work/calc.js",
        old_string: "2: const beta = 2;",
        new_string: "const beta = 200;"
      },
      { sessionId: sid }
    );
    assert.match(eRes, /The file \/workspace\/work\/calc\.js has been updated successfully/);
    assert.match(fs.readFileSync(path.join(ws, "work", "calc.js"), "utf-8"), /const beta = 200;/);

    // replace_all mengganti seluruh kemunculan kata kunci
    const eAll = await executeTool(
      "edit",
      {
        file_path: "/workspace/work/calc.js",
        old_string: "const ",
        new_string: "let ",
        replace_all: true
      },
      { sessionId: sid }
    );
    assert.match(eAll, /The file \/workspace\/work\/calc\.js has been updated\. All occurrences were successfully replaced\./);
    assert.doesNotMatch(fs.readFileSync(path.join(ws, "work", "calc.js"), "utf-8"), /\bconst\b/);

    // d) apply_patch dengan parameter DSH `input` + ringkasan A/M/D
    const patchInput = [
      "*** Begin Patch",
      "*** Update File: work/calc.js",
      "@@",
      "-let alpha = 1;",
      "+let alpha = 999;",
      "*** Add File: work/extra.js",
      "+module.exports = { ok: true };",
      "*** End Patch"
    ].join("\n");
    const pRes = await executeTool("apply_patch", { input: patchInput }, { sessionId: sid });
    assert.match(pRes, /M \/workspace\/work\/calc\.js/);
    assert.match(pRes, /A \/workspace\/work\/extra\.js/);
    assert.ok(fs.existsSync(path.join(ws, "work", "extra.js")));

    // workspace_undo tetap sinkron membatalkan edit/patch DSH
    const uRes = await executeTool("workspace_undo", { path: "/workspace/work/calc.js", steps: 1 }, { sessionId: sid });
    assert.match(uRes, /Undo berhasil|dikembalikan/i);
    assert.match(fs.readFileSync(path.join(ws, "work", "calc.js"), "utf-8"), /let alpha = 1;/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("2. DSH Search Suite: glob (mtime newest-first, basename-at-any-depth, anti-.env/symlink) & grep (grouped Line N:, include, broken regex fallback)", async () => {
  const sid = `test_dsh_search_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-dsh-sec-"));
  fs.writeFileSync(path.join(outsideTmp, "secret.ts"), "export const LEAKED_SECRET = 1;\n");

  try {
    fs.mkdirSync(path.join(ws, "work", "src", "deep"), { recursive: true });

    const oldFile = path.join(ws, "work", "src", "older.ts");
    const newFile = path.join(ws, "work", "src", "deep", "newest.ts");
    const pyFile = path.join(ws, "work", "src", "worker.py");

    fs.writeFileSync(oldFile, "export function validateToken() { return 'raw(paren['; }\n");
    fs.writeFileSync(newFile, "export function validateTokenV2() { return true; }\n");
    fs.writeFileSync(pyFile, "def validateToken():\n    return True\n");
    fs.writeFileSync(path.join(ws, "work", ".env"), "validateToken=SUPER_SECRET_ENV\n");
    fs.symlinkSync(path.join(outsideTmp, "secret.ts"), path.join(ws, "work", "src", "sym.ts"));

    // Atur mtime eksplisit agar urutan mtime descending deterministik
    const nowSec = Date.now() / 1000;
    fs.utimesSync(oldFile, nowSec - 120, nowSec - 120);
    fs.utimesSync(newFile, nowSec, nowSec);

    // glob pola tanpa '/' mencocokkan file di kedalaman mana pun & newest.ts berada di urutan pertama!
    const globOut = await executeTool("glob", { pattern: "*.ts", path: "/workspace/work" }, { sessionId: sid });
    const globLines = globOut.trim().split("\n").filter((l) => l.startsWith("/workspace/"));
    assert.equal(globLines[0], "/workspace/work/src/deep/newest.ts");
    assert.equal(globLines[1], "/workspace/work/src/older.ts");
    assert.ok(!globOut.includes("sym.ts"), "Symlink keluar tidak boleh muncul di glob");
    assert.ok(!globOut.includes(".env"), "File .env tidak boleh muncul di glob");

    // grep mengelompokkan per file dengan 'Line N:' + filter include '*.ts' + anti-.env
    const grepTs = await executeTool(
      "grep",
      { pattern: "validateToken", path: "/workspace/work", include: "*.ts" },
      { sessionId: sid }
    );
    assert.match(grepTs, /\/workspace\/work\/src\/older\.ts/);
    assert.match(grepTs, /Line 1: export function validateToken/);
    assert.doesNotMatch(grepTs, /worker\.py/);
    assert.doesNotMatch(grepTs, /SUPER_SECRET_ENV/);

    // grep otomatis fallback ke pencarian literal saat diberi pola regex rusak 'raw(paren['
    const grepBroken = await executeTool(
      "grep",
      { pattern: "raw(paren[", path: "/workspace/work" },
      { sessionId: sid }
    );
    assert.match(grepBroken, /older\.ts/);
    assert.match(grepBroken, /Line 1:/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outsideTmp, { recursive: true, force: true });
  }
});

test("3. DSH Bash & Jobs Suite: stdout/[stderr]/[exit code], promoteOnTimeout -> job_output incremental & wait, job_list/job_kill, & PreToolUse policy", async () => {
  const sid = `test_dsh_bash_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);

  try {
    fs.mkdirSync(path.join(ws, "work"), { recursive: true });

    // a) Pemisahan stdout, [stderr], dan [exit code: N] + workdir
    const fgOut = await executeTool(
      "bash",
      {
        description: "Test stdout stderr separation",
        command: 'pwd && echo "err_msg" >&2 && exit 3',
        workdir: "/workspace/work",
        _localExecForTest: true
      },
      { sessionId: sid }
    );
    assert.match(fgOut, /\/workspace\/work/);
    assert.match(fgOut, /\[stderr\]\nerr_msg/);
    assert.match(fgOut, /\[exit code: 3\]/);

    // b) promoteOnTimeout: perintah lambat melampaui timeoutMs TIDAK dibunuh, dipromosikan ke bgN,
    //    lalu job_output({ wait: true }) membaca sisa output secara incremental!
    const slowCmd = `node -e 'process.stdout.write("FASE_AWAL\\n"); setTimeout(() => { console.log("FASE_AKHIR_SELESAI"); }, 350);'`;
    const promotedOut = await executeTool(
      "bash",
      {
        description: "Build panjang simulasi promoteOnTimeout",
        command: slowCmd,
        timeoutMs: 120,
        _localExecForTest: true
      },
      { sessionId: sid }
    );
    const jobMatch = promotedOut.match(/\[still running after 120ms; moved to background job (bg\d+)\]/);
    assert.ok(jobMatch, `Output harus mempromosikan job ke bgN, dapat: ${promotedOut}`);
    const promotedId = jobMatch[1];

    // Tunggu selesai lewat job_output(wait: true)
    const waitedOut = await executeTool(
      "job_output",
      { job_id: promotedId, wait: true, timeoutMs: 5000 },
      { sessionId: sid }
    );
    assert.match(waitedOut, /FASE_AKHIR_SELESAI/);
    assert.match(waitedOut, /\[status: completed \| exit code: 0\]/);
    if (promotedOut.includes("FASE_AWAL")) {
      assert.doesNotMatch(waitedOut, /FASE_AWAL/, "Cursor incremental job_output tidak boleh mengulang output yang sudah terkirim");
    }

    // Panggilan berikutnya ketika tidak ada byte baru mengembalikan (no new output)
    const emptyRead = await executeTool("job_output", { job_id: promotedId }, { sessionId: sid });
    assert.match(emptyRead, /\(no new output\)/);

    // c) run_in_background + job_list + job_kill
    const daemonStart = await executeTool(
      "bash",
      {
        command: `node -e 'setInterval(() => {}, 1000)'`,
        run_in_background: true,
        _localExecForTest: true
      },
      { sessionId: sid }
    );
    const bgMatch = daemonStart.match(/\b(bg\d+)\b/);
    assert.ok(bgMatch);
    const daemonId = bgMatch[1];

    const listBefore = await executeTool("job_list", {}, { sessionId: sid });
    assert.match(listBefore, new RegExp(`${daemonId}.*running`));

    const killOut = await executeTool("job_kill", { job_id: daemonId }, { sessionId: sid });
    assert.match(killOut, /stopped|dihentikan/i);

    // d) PreToolUse security gate juga melindungi tool `bash`
    const blockedFork = await executeTool(
      "bash",
      { command: ":(){ :|:& };:", _localExecForTest: true },
      { sessionId: sid }
    );
    assert.match(blockedFork, /⛔/);

    const blockedForcePush = await executeTool(
      "bash",
      { command: "git push origin main --force", _localExecForTest: true },
      { sessionId: sid }
    );
    assert.match(blockedForcePush, /⛔|konfirmasi|ditolak/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("4. LSP / code_intel Alias, Cursor Position Symbol Lookup, Deferred Tools Auto-Activation, & Worktree Scoping", async () => {
  const sid = `test_dsh_lsp_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);

  try {
    clearActivatedBuiltinToolsForSession(sid);
    fs.mkdirSync(path.join(ws, "work", "svc", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "work", "svc", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src/**/*.ts"] })
    );
    fs.writeFileSync(
      path.join(ws, "work", "svc", "src", "math.ts"),
      "export function computeDiscount(price: number): number {\n  return price * 0.9;\n}\n"
    );
    fs.writeFileSync(
      path.join(ws, "work", "svc", "src", "cart.ts"),
      [
        'import { computeDiscount } from "./math";',
        "",
        "export function checkoutCart() {",
        "  return computeDiscount(100);",
        "}"
      ].join("\n")
    );

    // a) LSP alias dengan koordinat kursor (line + character tanpa parameter symbol!) melompat lintas file ke math.ts
    const lspDef = await executeTool(
      "lsp",
      {
        operation: "goToDefinition",
        filePath: "/workspace/work/svc/src/cart.ts",
        line: 4,
        character: 12
      },
      { sessionId: sid }
    );
    assert.match(lspDef, /\/workspace\/work\/svc\/src\/math\.ts:1/);
    assert.match(lspDef, /computeDiscount/);

    const lspDiag = await executeTool(
      "lsp",
      {
        operation: "diagnostics",
        filePath: "/workspace/work/svc"
      },
      { sessionId: sid }
    );
    assert.match(lspDiag, /0 error tipe\/kompilasi/);

    // b) Default tool definitions tetap ramping (termasuk tool kontrol Subagent v3), tool berat ditunda hingga relevan
    assert.ok(CORE_TOOL_DEFINITIONS.length <= 36);
    assert.ok(DEFERRED_TOOL_DEFINITIONS.length >= 18);

    const leanNames = new Set(getAllToolDefinitions(sid).map((t) => t.function.name));
    for (const core of ["read", "write", "edit", "apply_patch", "glob", "grep", "bash", "job_output", "job_list", "job_kill", "code_intel", "tool_search"]) {
      assert.ok(leanNames.has(core), `Core tool '${core}' wajib selalu aktif`);
    }
    assert.equal(leanNames.has("render_remotion_video"), false);
    assert.equal(leanNames.has("tts_speak"), false);

    // Auto-aktivasi instan dari teks pesan user di buildMessagesWithSystem
    buildMessagesWithSystem([{ role: "user", content: "Tolong buatkan video animasi Remotion 3D singkat" }], sid);
    const afterVideoPrompt = new Set(getAllToolDefinitions(sid).map((t) => t.function.name));
    assert.equal(afterVideoPrompt.has("render_remotion_video"), true);
    assert.equal(afterVideoPrompt.has("analyze_video_reference"), true);

    // Aktivasi on-demand lewat tool_search
    const searchOut = await executeTool("tool_search", { query: "tts_speak voice" }, { sessionId: sid });
    assert.match(searchOut, /tts_speak/);
    const afterToolSearch = new Set(getAllToolDefinitions(sid).map((t) => t.function.name));
    assert.equal(afterToolSearch.has("tts_speak"), true);

    // c) describeToolCall menampilkan deskripsi bersih untuk tool DSH baru
    assert.match(describeToolCall("bash", { description: "Run unit tests", command: "npm test" }), /Run unit tests — menjalankan `npm test`/);
    assert.match(describeToolCall("read", { file_path: "/workspace/work/svc/src/cart.ts" }), /membaca cart\.ts/);
    assert.match(describeToolCall("edit", { file_path: "/workspace/work/svc/src/cart.ts", replace_all: true }), /mengedit cart\.ts \(replace_all\)/);

    // d) Subagent worktree scoping mendukung argumen DSH (file_path, workdir, input)
    const wtInfo = {
      sandboxRepoPath: "/workspace/work",
      sandboxWorktreePath: "/workspace/.worktrees/sub_123"
    };
    assert.equal(
      scopeToolArgsToWorktree("edit", { file_path: "src/app.ts", old_string: "a", new_string: "b" }, wtInfo).file_path,
      "/workspace/.worktrees/sub_123/src/app.ts"
    );
    assert.equal(
      scopeToolArgsToWorktree("bash", { command: "npm test", workdir: "/workspace/work/api" }, wtInfo).workdir,
      "/workspace/.worktrees/sub_123/api"
    );
    assert.match(
      scopeToolArgsToWorktree("apply_patch", { input: "*** Begin Patch\n*** Update File: work/a.ts\n*** End Patch" }, wtInfo).input,
      /\*\*\* Update File: \/workspace\/\.worktrees\/sub_123\/work\/a\.ts/
    );
  } finally {
    clearActivatedBuiltinToolsForSession(sid);
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
