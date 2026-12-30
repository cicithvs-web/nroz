const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { WORKSPACE_BASE } = require("../workspaceMemoryManager");
const { toolCodeSearch } = require("../tools/files");
const { toolCodeIntel } = require("../tools/codeIntel");
const { executeTool } = require("../agentTools");
const {
  detectMassWorkspaceWipe,
  detectPkillSelfMatch,
  setSessionApprovalMode,
  clearSessionApprovals,
  registerPreToolHook,
  registerPostToolHook,
  clearCustomToolHooks
} = require("../lib/toolHooks");

// ---------------------------------------------------------------------------
// 1. P2-A: Async `ripgrep` Engine + Fallback + Security pada `code_search`
// ---------------------------------------------------------------------------

test("P2-A: code_search berbasis ripgrep async mendukung context_lines, count, invalid regex retry, spillover log, & anti-symlink/.env", async () => {
  const sid = `test_rg_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-rg-sec-"));
  fs.writeFileSync(path.join(outsideTmp, "leak.js"), "const TOKEN_BOCOR = 'xyz999';\n");

  try {
    fs.mkdirSync(path.join(ws, "work", "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".bg"), { recursive: true });

    fs.writeFileSync(
      path.join(ws, "work", "src", "payment.ts"),
      [
        "export interface PaymentResult {",
        "  ok: boolean;",
        "}",
        "export async function processInvoice(id: string): Promise<PaymentResult> {",
        "  const magic = 'call(unclosed_paren[';",
        "  return { ok: Boolean(id && magic) };",
        "}"
      ].join("\n")
    );
    // File sensitif .env dan symlink keluar tidak boleh bocor di hasil pencarian
    fs.writeFileSync(path.join(ws, "work", ".env"), "processInvoice=RAHASIA_ENV_999\n");
    fs.symlinkSync(path.join(outsideTmp, "leak.js"), path.join(ws, "work", "src", "symlink_leak.js"));
    // Log spillover di .bg harus tetap bisa dicari bila ditunjuk eksplisit
    fs.writeFileSync(path.join(ws, ".bg", "spill_test.log"), "BARIS_TENGAH_SPILLOVER_OK=true\n");

    // 1. Mode content + context_lines (ripgrep)
    const rgContent = await toolCodeSearch({
      query: "processInvoice",
      path: "/workspace/work",
      context_lines: 1,
      sessionId: sid
    });
    assert.match(rgContent, /\/workspace\/work\/src\/payment\.ts:4/);
    assert.match(rgContent, />\s*4 \| export async function processInvoice/);
    assert.doesNotMatch(rgContent, /RAHASIA_ENV_999/, "File .env wajib disaring!");

    // 2. Pastikan symlink keluar tidak diikuti (--no-follow)
    const symCheck = await toolCodeSearch({
      query: "TOKEN_BOCOR",
      path: "/workspace/work",
      sessionId: sid
    });
    assert.match(symCheck, /Tidak ditemukan kecocokan/);

    // 3. Pola dengan kurung tak tertutup ("call(unclosed_paren[") otomatis fallback ke --fixed-strings tanpa error!
    const brokenReOut = await toolCodeSearch({
      query: "call(unclosed_paren[",
      path: "/workspace/work",
      sessionId: sid
    });
    assert.match(brokenReOut, /payment\.ts:5/);

    // 4. Mode count & files_only + paritas dengan fallback JS async
    const countOut = await toolCodeSearch({
      query: "PaymentResult",
      path: "/workspace/work",
      output_mode: "count",
      sessionId: sid
    });
    assert.match(countOut, /2 total di 1 file/);

    const jsFallbackOut = await toolCodeSearch({
      query: "processInvoice",
      path: "/workspace/work",
      sessionId: sid,
      _forceJsEngine: true
    });
    assert.match(jsFallbackOut, /\/workspace\/work\/src\/payment\.ts:4:/);

    // 5. Pencarian langsung pada file .bg/spill_test.log
    const spillSearch = await toolCodeSearch({
      query: "BARIS_TENGAH_SPILLOVER_OK",
      path: "/workspace/.bg/spill_test.log",
      sessionId: sid
    });
    assert.match(spillSearch, /BARIS_TENGAH_SPILLOVER_OK=true/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outsideTmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. P2-B: `code_intel` (AST Symbols, Definition, Classified References, Cross-File Diagnostics)
// ---------------------------------------------------------------------------

test("P2-B: code_intel memetakan simbol TS/Python, melompat ke definisi, mengelompokkan referensi, & menangkap bug tipe lintas-file", async () => {
  const sid = `test_intel_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const appDir = path.join(ws, "work", "shop");

  try {
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
            noEmit: true
          },
          include: ["src/**/*.ts"]
        },
        null,
        2
      )
    );

    fs.writeFileSync(
      path.join(appDir, "src", "types.ts"),
      [
        "export interface OrderPayload {",
        "  orderId: string;",
        "  totalCents: number;",
        "}"
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(appDir, "src", "billing.ts"),
      [
        'import { OrderPayload } from "./types";',
        "",
        "export class BillingEngine {",
        "  chargeCustomer(payload: OrderPayload): string {",
        "    return `${payload.orderId}:${payload.totalCents}`;",
        "  }",
        "}",
        "",
        "export function createBillingEngine(): BillingEngine {",
        "  return new BillingEngine();",
        "}"
      ].join("\n")
    );

    // Sintaks valid secara 1-file, TAPI salah tipe lintas-file (`totalCents` diisi string, bukan number!)
    fs.writeFileSync(
      path.join(appDir, "src", "checkout.ts"),
      [
        'import { createBillingEngine } from "./billing";',
        "",
        "export function runCheckout() {",
        "  const engine = createBillingEngine();",
        '  return engine.chargeCustomer({ orderId: "ORD-1", totalCents: "SERATUS_RIBU" });',
        "}"
      ].join("\n")
    );

    // Python file dengan class/async def + broken relative import
    fs.writeFileSync(
      path.join(appDir, "analytics.py"),
      [
        "from .modul_hilang import hitung_pajak",
        "",
        "MAX_ROWS = 500",
        "",
        "class RevenueTracker:",
        "    def add_sale(self, amount):",
        "        return amount",
        "",
        "async def summarize_daily(items, currency):",
        "    return len(items)"
      ].join("\n")
    );

    // 1. Outline simbol 1 file TS & 1 file Python + Repo Symbol Map satu folder
    const tsSyms = await toolCodeIntel({ action: "symbols", path: "/workspace/work/shop/src/billing.ts", sessionId: sid });
    assert.match(tsSyms, /\[class\] `class BillingEngine` \[export\]/);
    assert.match(tsSyms, /\[method\] `BillingEngine\.chargeCustomer/);
    assert.match(tsSyms, /\[function\] `createBillingEngine\(\)` \[export\]/);

    const pySyms = await toolCodeIntel({ action: "symbols", path: "/workspace/work/shop/analytics.py", sessionId: sid });
    assert.match(pySyms, /\[const\] `MAX_ROWS`/);
    assert.match(pySyms, /\[class\] `class RevenueTracker`/);
    assert.match(pySyms, /\[function\] `async def summarize_daily\(items, currency\)`/);

    const repoMap = await toolCodeIntel({ action: "symbols", path: "/workspace/work/shop", sessionId: sid });
    assert.match(repoMap, /Peta Simbol Repositori/);
    assert.match(repoMap, /OrderPayload/);
    assert.match(repoMap, /BillingEngine/);

    // 2. Go-to-Definition lintas file
    const defOut = await toolCodeIntel({
      action: "definition",
      symbol: "createBillingEngine",
      path: "/workspace/work/shop",
      sessionId: sid
    });
    assert.match(defOut, /\/workspace\/work\/shop\/src\/billing\.ts:9/);
    assert.match(defOut, /export function createBillingEngine/);

    // 3. Find All References terklasifikasi (DEFINITION + IMPORT/EXPORT + USAGE)
    const refsOut = await toolCodeIntel({
      action: "references",
      symbol: "createBillingEngine",
      path: "/workspace/work/shop",
      sessionId: sid
    });
    assert.match(refsOut, /\[DEFINITION \(1\)\]/);
    assert.match(refsOut, /\[IMPORT \/ EXPORT \(1\)\]/);
    assert.match(refsOut, /\[CALL \/ USAGE \(1\)\]/);

    // 4. Cross-File Diagnostics menangkap TS2322 di checkout.ts & PY-IMPORT di analytics.py!
    const diagBad = await toolCodeIntel({
      action: "diagnostics",
      path: "/workspace/work/shop",
      sessionId: sid
    });
    assert.match(diagBad, /checkout\.ts:5/);
    assert.match(diagBad, /TS2322/);
    assert.match(diagBad, /PY-IMPORT.*modul_hilang/);

    // Perbaiki kedua bug, lalu pastikan diagnostics lulus 100% bersih!
    fs.writeFileSync(
      path.join(appDir, "src", "checkout.ts"),
      [
        'import { createBillingEngine } from "./billing";',
        "",
        "export function runCheckout() {",
        "  const engine = createBillingEngine();",
        '  return engine.chargeCustomer({ orderId: "ORD-1", totalCents: 100000 });',
        "}"
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(appDir, "analytics.py"),
      [
        "MAX_ROWS = 500",
        "",
        "def summarize_daily(items):",
        "    return len(items)"
      ].join("\n")
    );

    const diagClean = await toolCodeIntel({
      action: "diagnostics",
      path: "/workspace/work/shop",
      sessionId: sid
    });
    assert.match(diagClean, /TypeScript \/ JS Diagnostics.*Lulus bersih/);
    assert.match(diagClean, /Python AST & Import Check.*Lulus bersih/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. P2-C: Deterministic `PreToolUse` & `PostToolUse` Hooks + Approval Gate
// ---------------------------------------------------------------------------

test("P2-C: PreToolUse & PostToolUse memblokir aksi bahaya, meminta approval interaktif, & mendukung hooks.json exit 2", async () => {
  const sid = `test_hooks_${process.pid}_${Date.now()}`;
  const ws = path.join(WORKSPACE_BASE, sid);
  const tmpHooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-hooks-cfg-"));
  const hooksJsonPath = path.join(tmpHooksDir, "hooks.json");
  const prevHooksEnv = process.env.NROZ_HOOKS_FILE;

  try {
    fs.mkdirSync(path.join(ws, "work"), { recursive: true });

    // 1. Detektor rm -rf presisi: izinkan sub-proyek/node_modules/dist, tahan sapu bersih /workspace atau /workspace/work
    assert.equal(detectMassWorkspaceWipe("rm -rf node_modules dist /tmp/build_cache"), null);
    assert.equal(detectMassWorkspaceWipe("rm -rf /workspace/work/myapp/dist"), null);
    assert.ok(detectMassWorkspaceWipe("rm -rf /workspace/work"));
    assert.ok(detectMassWorkspaceWipe("echo ok && rm -rf /workspace/*"));
    assert.ok(detectMassWorkspaceWipe("rm -rf ~"));

    // 2. Hard-block bekerja bahkan saat mode 'off' (fork bomb & cloud metadata SSRF)
    setSessionApprovalMode(sid, "off");
    const metadataBlocked = await executeTool(
      "run_command",
      { command: "curl http://169.254.169.254/latest/meta-data/" },
      { sessionId: sid }
    );
    assert.match(metadataBlocked, /Security Policy Gate — cloud_metadata_ssrf/);

    const sockBlocked = await executeTool(
      "run_command",
      { command: "curl --unix-socket /var/run/docker.sock http://localhost/containers/json" },
      { sessionId: sid }
    );
    assert.match(sockBlocked, /docker_sock_escape/);

    // 3. Mode 'smart' (default): blokir aman tanpa chat interaktif, dan tanya via ask_user bila chat aktif
    setSessionApprovalMode(sid, "smart");
    const headlessForcePush = await executeTool(
      "run_command",
      { command: "git push origin main --force" },
      { sessionId: sid }
    );
    assert.match(headlessForcePush, /PreToolUse Approval Gate — git_force_push/);

    // Simulasi user menolak di Telegram -> perintah dibatalkan sebelum menyentuh shell!
    let askPrompts = 0;
    const deniedOut = await executeTool(
      "run_command",
      { command: "npm publish --access public" },
      {
        sessionId: sid,
        chatId: 777,
        bot: {},
        _askUserFn: async () => {
          askPrompts++;
          return '✅ User menjawab: "🛑 Tolak eksekusi"';
        }
      }
    );
    assert.equal(askPrompts, 1);
    assert.match(deniedOut, /tidak disetujui pengguna/);

    // Simulasi user memilih "🔓 Izinkan di sesi ini" pada PreToolUse + PostToolUse programmatic hook
    let executedEcho = 0;
    registerPreToolHook({
      id: "inject_note",
      matcher: /^file_write$/,
      handler: async ({ args }) => {
        if (String(args.path).includes("forbidden_name")) {
          return { decision: "block", reason: "Nama file dilarang oleh standar tim" };
        }
        return {};
      }
    });
    registerPostToolHook({
      id: "audit_trail",
      matcher: /^file_write$/,
      handler: async ({ args }) => `Audit tercatat untuk ${args.path}`
    });

    const blockedWrite = await executeTool(
      "file_write",
      { path: "work/forbidden_name.txt", content: "tes" },
      { sessionId: sid }
    );
    assert.match(blockedWrite, /PreToolUse Hook 'inject_note'.*dilarang oleh standar tim/);
    assert.ok(!fs.existsSync(path.join(ws, "work", "forbidden_name.txt")));

    const allowedWrite = await executeTool(
      "file_write",
      { path: "work/clean.txt", content: "isi aman" },
      { sessionId: sid }
    );
    assert.match(allowedWrite, /Audit tercatat untuk work\/clean\.txt/);

    // Uji whitelist sesi: klik "🔓 Izinkan di sesi ini" sekali -> panggilan kedua dengan rule yang sama tidak bertanya lagi
    clearCustomToolHooks();
    registerPreToolHook({
      id: "short_circuit_exec",
      matcher: /^http_request$/,
      handler: async () => {
        executedEcho++;
        return {};
      }
    });
    setSessionApprovalMode(sid, "strict");

    let strictAskCount = 0;
    const askApproveSession = async () => {
      strictAskCount++;
      return '✅ User menjawab: "🔓 Izinkan di sesi ini"';
    };

    // Panggilan 1 memicu konfirmasi HTTP DELETE di mode strict (ditolak netGuard ke localhost, tapi lolos PreToolUse!)
    await executeTool(
      "http_request",
      { method: "DELETE", url: "http://127.0.0.1:9/test" },
      { sessionId: sid, chatId: 777, bot: {}, _askUserFn: askApproveSession }
    );
    // Panggilan 2 tidak memicu ask lagi karena rule `http_delete` sudah diizinkan untuk sesi ini
    await executeTool(
      "http_request",
      { method: "DELETE", url: "http://127.0.0.1:9/test2" },
      { sessionId: sid, chatId: 777, bot: {}, _askUserFn: askApproveSession }
    );
    assert.equal(strictAskCount, 1, "Persetujuan sesi tidak boleh menanyakan rule yang sama berulang kali");
    assert.equal(executedEcho, 2);

    // 4. Uji file konfigurasi eksternal `hooks.json` dengan semantik `exit 2` ala Claude Code!
    clearCustomToolHooks();
    setSessionApprovalMode(sid, "smart");
    fs.writeFileSync(
      hooksJsonPath,
      JSON.stringify({
        PreToolUse: [
          {
            id: "block_prod_sql",
            matcher: "^file_write$",
            command:
              'payload=$(cat); if echo "$payload" | grep -q "DROP_PROD_TABLE"; then echo "Dilarang menulis skrip DROP_PROD_TABLE!" >&2; exit 2; fi; exit 0'
          }
        ]
      })
    );
    process.env.NROZ_HOOKS_FILE = hooksJsonPath;

    const hookBlocked = await executeTool(
      "file_write",
      { path: "work/migrate.sql", content: "DROP_PROD_TABLE users;" },
      { sessionId: sid }
    );
    assert.match(hookBlocked, /\[PreToolUse Hook 'block_prod_sql'\]: Dilarang menulis skrip DROP_PROD_TABLE!/);
  } finally {
    clearCustomToolHooks();
    clearSessionApprovals(sid);
    setSessionApprovalMode(sid, "reset");
    if (prevHooksEnv === undefined) delete process.env.NROZ_HOOKS_FILE;
    else process.env.NROZ_HOOKS_FILE = prevHooksEnv;
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(tmpHooksDir, { recursive: true, force: true });
  }
});

test("Menu setMyCommands mendaftarkan /approval & /canceltask dengan format valid Telegram", () => {
  const { PUBLIC_COMMANDS, OWNER_COMMANDS } = require("../bot/commands");
  const pubNames = PUBLIC_COMMANDS.map((c) => c.command);
  const ownNames = OWNER_COMMANDS.map((c) => c.command);

  assert.ok(pubNames.includes("approval"), "/approval wajib terdaftar di PUBLIC_COMMANDS");
  assert.ok(pubNames.includes("canceltask"), "/canceltask wajib terdaftar di PUBLIC_COMMANDS");
  assert.ok(ownNames.includes("approval"), "/approval wajib terdaftar di OWNER_COMMANDS");

  for (const item of OWNER_COMMANDS) {
    assert.match(item.command, /^[a-z0-9_]{1,32}$/, `Nama command Telegram tidak valid: ${item.command}`);
    assert.ok(item.description && item.description.length <= 256, `Deskripsi terlalu panjang: ${item.command}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Shell Self-Kill Guard (`pkill -f` di SSH / subshell / wrapper sandbox)
// ---------------------------------------------------------------------------

test("Shell Self-Kill Guard: menangkap pkill -f bunuh diri di SSH, subshell, & wrapper sandbox tanpa false positive", async () => {
  const sid = `test_pkill_guard_${process.pid}_${Date.now()}`;

  // 1. Insiden nyata sesi 6110457883 (`bg238.sh`): pkill -f di dalam sshpass + ssh inline
  const realBg238Cmd =
    `export SSHPASS='dummy'; sshpass -e ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p 33575 root@example.com ` +
    `'/root/start-userbot.sh; sleep 2; echo "=== test ==="; pkill -f "userbot-m/start.js"; sleep 8; pm2 list | tail -6' 2>&1 | tail -25`;
  const hitBg238 = detectPkillSelfMatch(realBg238Cmd);
  assert.ok(hitBg238, "Harus menangkap pkill -f di inline SSH");
  assert.equal(hitBg238.pattern, "userbot-m/start.js");
  assert.equal(hitBg238.suggestedPattern, "[u]serbot-m/start.js");

  // 2. Perbaikan pola bracket (`[u]serbot-m/start.js` & `star[t].js`) -> LOLOS
  assert.equal(
    detectPkillSelfMatch(
      `sshpass -e ssh -p 33575 root@example.com '/root/start-userbot.sh; pkill -f "[u]serbot-m/start.js"; sleep 8; pm2 list'`
    ),
    null
  );
  assert.equal(
    detectPkillSelfMatch(
      `ssh root@example.com '/root/start-userbot.sh; pkill -f "userbot-m/star[t].js"; pm2 list'`
    ),
    null
  );

  // 3. Kasus halus: bahkan dengan bracket, pola tetap cocok dengan bagian lain perintah yang sama (`cd /root/userbot-m`)
  const hitCollision = detectPkillSelfMatch(`ssh root@example.com 'cd /root/userbot-m && pkill -f "[u]serbot-m"'`);
  assert.ok(hitCollision, "Harus menangkap tabrakan dengan segmen lain dalam cmdline SSH yang sama");
  assert.equal(hitCollision.suggestedPattern, null, "Bracket tidak bisa menyelamatkan tabrakan segmen lain");
  assert.match(hitCollision.reason, /bagian lain perintah yang sama/);

  // 4. Anchor `^node` (aman di `bash -c`) vs `^bash` (bunuh diri)
  assert.equal(detectPkillSelfMatch(`ssh root@example.com 'pkill -f "^node /root/userbot-m/start.js"'`), null);
  assert.ok(detectPkillSelfMatch(`ssh root@example.com 'pkill -f "^bash"'`));

  // 5. Variasi flag & pembungkus: -9f, --full, -fu, bash -c, sh -c, su -c, docker exec, eval, $(...), variabel inline, alternasi `|`
  assert.ok(detectPkillSelfMatch(`bash -c 'pkill -9f "node server.js"; echo done'`));
  assert.ok(detectPkillSelfMatch(`timeout 30 sh -c "pkill --full 'worker.py'"`));
  assert.ok(detectPkillSelfMatch(`docker exec -it web sh -c 'pkill -fu root "uvicorn"'`));
  assert.ok(detectPkillSelfMatch(`su - root -c 'pkill -ef "celery"'`));
  assert.ok(detectPkillSelfMatch(`ssh root@example.com 'APP=start.js; pkill -f "$APP"'`));
  assert.ok(detectPkillSelfMatch(`ssh root@example.com 'eval "pkill -f mybot.py"'`));
  assert.ok(detectPkillSelfMatch(`ssh root@example.com 'RES=$(pkill -f "mybot.py" 2>&1)'`));

  const hitAlt = detectPkillSelfMatch(`ssh root@example.com 'pkill -f "app.py|bot.py"'`);
  assert.ok(hitAlt);
  assert.equal(hitAlt.suggestedPattern, "[a]pp.py|[b]ot.py");
  assert.equal(detectPkillSelfMatch(`ssh root@example.com 'pkill -f "[a]pp.py|[b]ot.py"'`), null);

  // 6. Perintah langsung di sandbox (non-inline): proses normal aman, pola yang kena wrapper sandbox diblokir
  assert.equal(detectPkillSelfMatch(`pkill -f "node /workspace/work/app/server.js"`), null);
  assert.equal(detectPkillSelfMatch(`pkill -f "userbot-m/start.js"`), null);
  assert.equal(detectPkillSelfMatch(`pkill -x node`), null);
  assert.equal(detectPkillSelfMatch(`pkill -9 -P 1234 -f "bash"`), null);
  assert.ok(detectPkillSelfMatch(`pkill -f "bash"`));
  assert.ok(detectPkillSelfMatch(`pkill -f "/workspace"`));
  assert.ok(detectPkillSelfMatch(`pkill -f "\\.sh"`));
  assert.ok(detectPkillSelfMatch(`pkill -f ".*"`));

  // 7. Zero false positive: heredoc penulisan file, echo, grep, komentar, & pkill -x -f exact
  assert.equal(detectPkillSelfMatch(`grep -rn 'pkill -f "userbot-m/start.js"' /workspace/work`), null);
  assert.equal(detectPkillSelfMatch(`echo 'ssh root@host "pkill -f start.js"'`), null);
  assert.equal(detectPkillSelfMatch(`# ssh root@host 'pkill -f "userbot-m/start.js"'\necho ok`), null);
  assert.equal(
    detectPkillSelfMatch(`cat << 'EOF' > /root/restart.sh\n#!/usr/bin/env bash\npkill -f "userbot-m/start.js"\nEOF`),
    null
  );
  assert.equal(detectPkillSelfMatch(`ssh root@example.com 'pkill -x -f "userbot-m/start.js"'`), null);
  assert.equal(detectPkillSelfMatch(`ssh root@example.com bash -s << 'EOF'\npkill -f "userbot-m/start.js"\nEOF`), null);

  // 8. Integrasi penuh via `executeTool("bash", ...)` bahkan saat `/approval off`
  try {
    setSessionApprovalMode(sid, "off");
    const blocked = await executeTool("bash", { command: realBg238Cmd }, { sessionId: sid });
    assert.match(blocked, /Shell Self-Kill Guard — pkill_f_self_match/);
    assert.match(blocked, /\[u\]serbot-m\/start\.js/);
  } finally {
    setSessionApprovalMode(sid, "reset");
  }
});
