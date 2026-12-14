const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const { executeTool } = require("../agentTools");
const { getLspStatus } = require("../lib/lspManager");
const {
  SANDBOX_IMAGE,
  BROWSER_PROFILES_BASE,
  HOMES_BASE,
  getSafeSessionId,
  getSessionWorkspace,
  getSafeContainerName,
  isSandboxRunning,
  resetSandbox
} = require("../sandboxManager");

function canRunRealSandbox() {
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "pipe", timeout: 5000 });
    execFileSync("docker", ["image", "inspect", SANDBOX_IMAGE], { stdio: "pipe", timeout: 5000 });
    return true;
  } catch (_) {
    return false;
  }
}

test(
  "Real Docker Sandbox Smoke Test: bash, promoteOnTimeout/job_*, & code_intel/lsp synced with nroz-sandbox:latest",
  {
    skip: !canRunRealSandbox() && `Docker / ${SANDBOX_IMAGE} tidak tersedia`,
    timeout: 180_000
  },
  async () => {
    const sid = `smoke_real_sb_${process.pid}_${Date.now()}`;
    const safeSid = getSafeSessionId(sid);
    const hostWs = getSessionWorkspace(sid);
    const containerName = getSafeContainerName(sid);

    try {
      fs.mkdirSync(path.join(hostWs, "work"), { recursive: true });

      // 1. bash foreground di container Docker sandbox sungguhan
      const fgOut = await executeTool(
        "bash",
        {
          description: "Smoke test container env",
          command: 'test -f /.dockerenv && echo "REAL_DOCKER=1" && pwd && echo "STDERR_LINE" >&2 && exit 7',
          workdir: "/workspace/work"
        },
        { sessionId: sid }
      );
      assert.equal(isSandboxRunning(sid), true, "Container sandbox harus aktif berjalan setelah perintah bash pertama");
      assert.match(fgOut, /REAL_DOCKER=1/);
      assert.match(fgOut, /\/workspace\/work/);
      assert.match(fgOut, /\[stderr\]\nSTDERR_LINE/);
      assert.match(fgOut, /\[exit code: 7\]/);

      // Gagal launch pada workdir tidak ada tidak boleh menyisakan file .sh/.out sementara
      const badWorkdirOut = await executeTool(
        "bash",
        {
          description: "Missing workdir check",
          command: "pwd",
          workdir: "/workspace/missing_dir_xyz"
        },
        { sessionId: sid }
      );
      assert.match(badWorkdirOut, /❌ Error: failed to launch bash command/);
      const bgDir = path.join(hostWs, ".bg");
      const leftoverBg = fs.existsSync(bgDir) ? fs.readdirSync(bgDir).filter((f) => /\.(sh|out)$/.test(f)) : [];
      assert.deepEqual(leftoverBg, [], `File .sh/.out sisa gagal launch harus dibersihkan: ${leftoverBg.join(", ")}`);

      // 2. promoteOnTimeout -> job_output incremental cursor & wait: true
      const promotedOut = await executeTool(
        "bash",
        {
          description: "Long container task",
          command:
            'python3 -u -c "import sys, time; print(\'SB_STAGE_1\'); sys.stderr.write(\'SB_WARN_1\\n\'); sys.stderr.flush(); time.sleep(1.2); print(\'SB_STAGE_2_OK\')"',
          workdir: "/workspace/work",
          timeoutMs: 350
        },
        { sessionId: sid }
      );
      const jobMatch = promotedOut.match(/\[still running after 350ms; moved to background job (bg\d+)\]/);
      assert.ok(jobMatch, `Perintah lambat harus dipromosikan ke bgN, dapat:\n${promotedOut}`);
      const promotedId = jobMatch[1];

      const waitedOut = await executeTool(
        "job_output",
        { job_id: promotedId, wait: true, timeoutMs: 10_000 },
        { sessionId: sid }
      );
      assert.match(waitedOut, /SB_STAGE_2_OK/);
      assert.match(waitedOut, /\[status: completed \| exit code: 0\]/);
      if (promotedOut.includes("SB_STAGE_1")) {
        assert.doesNotMatch(waitedOut, /SB_STAGE_1/, "Cursor job_output tidak boleh mengulang output awal");
      } else {
        assert.match(waitedOut, /SB_STAGE_1/);
      }
      if (promotedOut.includes("SB_WARN_1")) {
        assert.doesNotMatch(waitedOut, /SB_WARN_1/, "Cursor job_output tidak boleh mengulang stderr awal");
      }

      const emptyRead = await executeTool("job_output", { job_id: promotedId }, { sessionId: sid });
      assert.match(emptyRead, /\(no new output\)/);
      assert.match(emptyRead, /\[status: completed \| exit code: 0\]/);

      // 3. run_in_background + nested process tree + job_list + job_kill (tanpa grandchild yatim)
      const daemonStart = await executeTool(
        "bash",
        {
          description: "Nested container daemon",
          command: 'bash -c "node -e \\"console.log(\'SB_DAEMON_UP\'); setInterval(() => {}, 1000)\\" && echo UNREACHABLE"',
          workdir: "/workspace/work",
          run_in_background: true
        },
        { sessionId: sid }
      );
      const bgMatch = daemonStart.match(/\b(bg\d+)\b/);
      assert.ok(bgMatch, `run_in_background harus mengembalikan job id, dapat:\n${daemonStart}`);
      const daemonId = bgMatch[1];

      let daemonOut = "";
      let accumulatedDaemonOut = "";
      const pollDeadline = Date.now() + 4000;
      while (Date.now() < pollDeadline) {
        daemonOut = await executeTool("job_output", { job_id: daemonId }, { sessionId: sid });
        accumulatedDaemonOut += "\n" + daemonOut;
        if (accumulatedDaemonOut.includes("SB_DAEMON_UP") && /\[status: running/.test(daemonOut)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.match(accumulatedDaemonOut, /SB_DAEMON_UP/);
      assert.match(daemonOut, /\[status: running/);

      const psBeforeKill = execFileSync("docker", ["exec", containerName, "ps", "-eo", "args"], {
        encoding: "utf-8"
      });
      assert.match(psBeforeKill, /setInterval/, "Proses grandchild node harus aktif berjalan di container");

      const listBefore = await executeTool("job_list", {}, { sessionId: sid });
      assert.match(listBefore, new RegExp(`${daemonId}.*running.*cwd=/workspace/work`));
      assert.match(listBefore, new RegExp(`${promotedId}.*completed \\(exit 0\\)`));

      const killOut = await executeTool("job_kill", { job_id: daemonId }, { sessionId: sid });
      assert.equal(killOut, `stopped background job ${daemonId}`);

      const listAfter = await executeTool("job_list", {}, { sessionId: sid });
      assert.match(listAfter, new RegExp(`${daemonId}.*killed \\(exit 130\\)`));

      const psAfterKill = execFileSync("docker", ["exec", containerName, "ps", "-eo", "args"], {
        encoding: "utf-8"
      });
      assert.equal(
        /setInterval/.test(psAfterKill),
        false,
        `Tidak boleh ada proses grandchild yatim tersisa setelah job_kill:\n${psAfterKill}`
      );

      // 4. code_intel & lsp sinkron dengan container sandbox (symbols, definition, references, & [sandbox] diagnostics)
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/tsconfig.json",
          content: JSON.stringify(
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
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/src/pricing.ts",
          content: [
            "export interface OrderItem {",
            "  sku: string;",
            "  price: number;",
            "  qty: number;",
            "}",
            "",
            "export function calculateInvoiceTotal(items: OrderItem[]): number {",
            "  return items.reduce((sum, item) => sum + item.price * item.qty, 0);",
            "}",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/src/checkout.ts",
          content: [
            'import { calculateInvoiceTotal, OrderItem } from "./pricing";',
            "",
            "export function runCheckout(items: OrderItem[]) {",
            "  return calculateInvoiceTotal(items);",
            "}",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/py_pkg/__init__.py",
          content: ""
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/py_pkg/tax.py",
          content: [
            "def compute_vat(amount: float) -> float:",
            "    return amount * 0.11",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/py_pkg/runner.py",
          content: [
            "from .tax import compute_vat",
            "",
            "def total_with_vat(x: float) -> float:",
            "    return x + compute_vat(x)",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );

      const repoMap = await executeTool(
        "code_intel",
        { action: "symbols", path: "/workspace/work/app" },
        { sessionId: sid }
      );
      assert.match(repoMap, /calculateInvoiceTotal/);
      assert.match(repoMap, /compute_vat/);

      const lspDef = await executeTool(
        "lsp",
        {
          operation: "goToDefinition",
          filePath: "/workspace/work/app/src/checkout.ts",
          line: 4,
          character: 12
        },
        { sessionId: sid }
      );
      assert.match(lspDef, /\/workspace\/work\/app\/src\/pricing\.ts:7/);
      assert.match(lspDef, /calculateInvoiceTotal/);

      const refs = await executeTool(
        "code_intel",
        { action: "references", path: "/workspace/work/app", symbol: "calculateInvoiceTotal" },
        { sessionId: sid }
      );
      assert.match(refs, /\[DEFINITION \(1\)\]/);
      assert.match(refs, /\[IMPORT \/ EXPORT \(1\)\]/);
      assert.match(refs, /\[CALL \/ USAGE \(1\)\]/);

      const cleanDiag = await executeTool(
        "code_intel",
        { action: "diagnostics", path: "/workspace/work/app" },
        { sessionId: sid }
      );
      assert.match(cleanDiag, /TypeScript \/ JS Diagnostics \[sandbox\].*0 error tipe\/kompilasi/);
      assert.match(cleanDiag, /Python AST & Import Check \[sandbox\].*0 masalah/);

      // Suntikkan error lintas-file via read + edit
      await executeTool("read", { file_path: "/workspace/work/app/src/checkout.ts" }, { sessionId: sid });
      await executeTool(
        "edit",
        {
          file_path: "/workspace/work/app/src/checkout.ts",
          old_string: "return calculateInvoiceTotal(items);",
          new_string: 'return calculateInvoiceTotal("BROKEN_ARG");'
        },
        { sessionId: sid }
      );
      await executeTool("read", { file_path: "/workspace/work/app/py_pkg/runner.py" }, { sessionId: sid });
      await executeTool(
        "edit",
        {
          file_path: "/workspace/work/app/py_pkg/runner.py",
          old_string: "from .tax import compute_vat",
          new_string: "from .tax import compute_vat\nfrom .nonexistent_mod import nope"
        },
        { sessionId: sid }
      );

      const brokenDiag = await executeTool(
        "code_intel",
        { action: "diagnostics", path: "/workspace/work/app" },
        { sessionId: sid }
      );
      assert.match(brokenDiag, /TypeScript \/ JS Diagnostics \[sandbox\]/);
      assert.match(brokenDiag, /\/workspace\/work\/app\/src\/checkout\.ts:4:\d+.*TS2345/);
      assert.match(brokenDiag, /Python AST & Import Check \[sandbox\]/);
      assert.match(brokenDiag, /\/workspace\/work\/app\/py_pkg\/runner\.py:2.*PY-IMPORT/);

      // 5. Stateful LSP Sungguhan di Container (TS 7 `tsc --lsp` + Python `pyright-langserver`):
      //    a) Type-aware disambiguation: `User.save()` vs `Order.save()` (hanya lompat & referensi ke Order.save!)
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/src/models.ts",
          content: [
            "export class User {",
            '  save(id: number): string { return "user:" + id; }',
            "}",
            "",
            "export class Order {",
            "  save(total: number): number { return total * 2; }",
            "}",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/src/consumer.ts",
          content: [
            'import { User, Order } from "./models";',
            "export function runConsumer(u: User, o: Order) {",
            "  const r1 = u.save(1);",
            "  const r2 = o.save(42);",
            "  return { r1, r2 };",
            "}",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );

      // Cursor di `o.save` (line 4, col 17) -> WAJIB menunjuk ke Order.save (models.ts:6), BUKAN User.save (models.ts:2)!
      const tsStateDef = await executeTool(
        "code_intel",
        { action: "definition", path: "/workspace/work/app/src/consumer.ts", line: 4, character: 17 },
        { sessionId: sid }
      );
      assert.match(tsStateDef, /\[lsp:typescript · sandbox\]/);
      assert.match(tsStateDef, /\/workspace\/work\/app\/src\/models\.ts:6:/);
      assert.doesNotMatch(tsStateDef, /\/workspace\/work\/app\/src\/models\.ts:2:/);

      const tsStateRefs = await executeTool(
        "code_intel",
        { action: "references", path: "/workspace/work/app/src/consumer.ts", line: 4, character: 17 },
        { sessionId: sid }
      );
      assert.match(tsStateRefs, /\[lsp:typescript · sandbox\]/);
      assert.match(tsStateRefs, /o\.save\(42\)/);
      assert.doesNotMatch(tsStateRefs, /u\.save\(1\)/);

      // Hover tipe inferred `const r2: number`
      const tsHover = await executeTool(
        "code_intel",
        { action: "hover", path: "/workspace/work/app/src/consumer.ts", line: 4, character: 10 },
        { sessionId: sid }
      );
      assert.match(tsHover, /\[lsp:typescript · sandbox\]/);
      assert.match(tsHover, /r2:\s*number/);

      // Call Hierarchy: incoming_calls untuk Order.save (models.ts:6:4) -> runConsumer
      const tsIncoming = await executeTool(
        "code_intel",
        { action: "incoming_calls", path: "/workspace/work/app/src/models.ts", line: 6, character: 4 },
        { sessionId: sid }
      );
      assert.match(tsIncoming, /\[lsp:typescript · sandbox\]/);
      assert.match(tsIncoming, /runConsumer/);

      //    b) Python Stateful LSP (`pyright-langserver`): disambiguasi DomesticTax.compute vs ExportTax.compute + hover + live didChange typecheck
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/py_pkg/models.py",
          content: [
            "class DomesticTax:",
            "    def compute(self, amount: float) -> float:",
            "        return amount * 0.11",
            "",
            "class ExportTax:",
            "    def compute(self, amount: float) -> int:",
            "        return 0",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );
      await executeTool(
        "write",
        {
          file_path: "/workspace/work/app/py_pkg/use_tax.py",
          content: [
            "from .models import DomesticTax, ExportTax",
            "",
            "def run_tax(d: DomesticTax, e: ExportTax):",
            "    a = d.compute(100.0)",
            "    b = e.compute(200.0)",
            "    return a + b",
            ""
          ].join("\n")
        },
        { sessionId: sid }
      );

      // Cursor di `d.compute` (line 4, col 13) -> WAJIB ke DomesticTax.compute (models.py:2), BUKAN ExportTax.compute (models.py:6)
      const pyStateDef = await executeTool(
        "code_intel",
        { action: "definition", path: "/workspace/work/app/py_pkg/use_tax.py", line: 4, character: 13 },
        { sessionId: sid }
      );
      assert.match(pyStateDef, /\[lsp:python · sandbox\]/);
      assert.match(pyStateDef, /\/workspace\/work\/app\/py_pkg\/models\.py:2:/);
      assert.doesNotMatch(pyStateDef, /\/workspace\/work\/app\/py_pkg\/models\.py:6:/);

      const pyHover = await executeTool(
        "code_intel",
        { action: "hover", path: "/workspace/work/app/py_pkg/use_tax.py", line: 4, character: 5 },
        { sessionId: sid }
      );
      assert.match(pyHover, /\[lsp:python · sandbox\]/);
      assert.match(pyHover, /a:\s*float/);

      const activeBefore = getLspStatus(sid);
      const tsDaemon = activeBefore.find((d) => d.language === "typescript" && d.inSandbox);
      const pyDaemon = activeBefore.find((d) => d.language === "python" && d.inSandbox);
      assert.ok(tsDaemon, `Daemon Stateful LSP TypeScript harus hidup di sandbox, got: ${JSON.stringify(activeBefore)}`);
      assert.ok(pyDaemon, `Daemon Stateful LSP Python (Pyright) harus hidup di sandbox, got: ${JSON.stringify(activeBefore)}`);

      // Edit file Python dengan salah tipe argumen -> auto-sync didChange + single-file Stateful LSP & Pyright folder check menangkap reportArgumentType!
      await executeTool("read", { file_path: "/workspace/work/app/py_pkg/use_tax.py" }, { sessionId: sid });
      await executeTool(
        "edit",
        {
          file_path: "/workspace/work/app/py_pkg/use_tax.py",
          old_string: "a = d.compute(100.0)",
          new_string: 'a = d.compute("INVALID_STR")'
        },
        { sessionId: sid }
      );

      const pySingleDiag = await executeTool(
        "code_intel",
        { action: "diagnostics", path: "/workspace/work/app/py_pkg/use_tax.py" },
        { sessionId: sid }
      );
      assert.match(pySingleDiag, /\[lsp:python · sandbox\]/);
      assert.match(pySingleDiag, /reportArgumentType/);

      const dirDiagWithPyright = await executeTool(
        "code_intel",
        { action: "diagnostics", path: "/workspace/work/app" },
        { sessionId: sid }
      );
      assert.match(dirDiagWithPyright, /Python Typecheck \(Pyright\) \[sandbox\]/);
      assert.match(dirDiagWithPyright, /reportArgumentType/);

      // Pastikan PID daemon tetap sama (benar-benar stateful/persisten lintas panggilan!)
      const activeAfter = getLspStatus(sid);
      assert.equal(activeAfter.find((d) => d.language === "typescript")?.pid, tsDaemon.pid);
      assert.equal(activeAfter.find((d) => d.language === "python")?.pid, pyDaemon.pid);
    } finally {
      resetSandbox(sid);
      assert.equal(isSandboxRunning(sid), false, "Container smoke test harus mati dan terhapus setelah resetSandbox");
      assert.equal(getLspStatus(sid).length, 0, "Semua daemon Stateful LSP sesi harus ikut bersih setelah resetSandbox");
      fs.rmSync(hostWs, { recursive: true, force: true });
      fs.rmSync(path.join(BROWSER_PROFILES_BASE, safeSid), { recursive: true, force: true });
      fs.rmSync(path.join(HOMES_BASE, safeSid), { recursive: true, force: true });
    }
  }
);
