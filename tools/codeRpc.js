/**
 * tools/codeRpc.js — Programmatic Tool Calling / RPC Sandbox (`execute_code_rpc`)
 *
 * Persis seperti `code_execution_tool.py` & `code_execution_rpc.py` di NousResearch/hermes-agent
 * dan Anthropic Programmatic Tool Calling (PTC):
 *   - AI menulis 1 skrip JavaScript (Node.js async) atau Python yang di dalamnya dapat memanggil
 *     banyak tool Nroz secara loop maupun paralel (`await Promise.all(...)`) lewat objek global `tools`!
 *   - Komunikasi RPC berjalan di atas pipa stdin/stdout bertanda token unik per eksekusi (tanpa membuka
 *     port jaringan apa pun!), lalu hanya mencetak ringkasan matang ke LLM dalam SATU ronde!
 */

const crypto = require("crypto");
const { spawn } = require("child_process");
const { ensureSandboxAsync, toSandboxCwd } = require("../sandboxManager.js");
const { truncateWithSpill } = require("./common");

/** Tool yang tidak boleh dipanggil secara rekursif dari dalam skrip RPC demi keamanan loop. */
const BLOCKED_RPC_TOOLS = new Set([
  "execute_code_rpc",
  "delegate_task",
  "delegate_parallel_tasks",
  "ask_user"
]);

const DEFAULT_MAX_RPC_CALLS = 30;
const DEFAULT_TIMEOUT_MS = 120_000;

function buildNodeHarness(userCode, token) {
  return `
const readline = require("readline");
const __TOKEN = ${JSON.stringify(token)};
const __REQ_PREFIX = "__NROZ_RPC_REQ_" + __TOKEN + "__:";
const __RES_PREFIX = "__NROZ_RPC_RES_" + __TOKEN + "__:";
let __rpcSeq = 0;
const __pending = new Map();

const __rl = readline.createInterface({ input: process.stdin, terminal: false });
__rl.on("line", (line) => {
  if (!line.startsWith(__RES_PREFIX)) return;
  try {
    const msg = JSON.parse(line.slice(__RES_PREFIX.length));
    const p = __pending.get(msg.id);
    if (p) {
      __pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    }
  } catch (_) {}
});

function __callTool(name, args = {}) {
  const id = ++__rpcSeq;
  return new Promise((resolve, reject) => {
    __pending.set(id, { resolve, reject });
    process.stdout.write(__REQ_PREFIX + JSON.stringify({ id, name, args }) + "\\n");
  });
}

const tools = new Proxy(
  { call: __callTool },
  {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== "string" || prop === "then") return undefined;
      return (args = {}) => __callTool(prop, args);
    }
  }
);
globalThis.tools = tools;
globalThis.nroz = tools;

(async () => {
  const __fn = Object.getPrototypeOf(async function(){}).constructor("tools", ${JSON.stringify(userCode)});
  const __ret = await __fn(tools);
  if (__ret !== undefined) {
    console.log(typeof __ret === "string" ? __ret : JSON.stringify(__ret, null, 2));
  }
})()
  .then(() => { __rl.close(); process.exit(0); })
  .catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    __rl.close();
    process.exit(1);
  });
`.trim();
}

function buildPythonHarness(userCode, token) {
  return `
import sys, json

_TOKEN = ${JSON.stringify(token)}
_REQ_PREFIX = f"__NROZ_RPC_REQ_{_TOKEN}__:"
_RES_PREFIX = f"__NROZ_RPC_RES_{_TOKEN}__:"

class _NrozTools:
    def __init__(self):
        self._seq = 0

    def call(self, name, args=None, **kwargs):
        self._seq += 1
        req_id = self._seq
        payload = dict(args) if isinstance(args, dict) else {}
        payload.update(kwargs)
        sys.stdout.write(_REQ_PREFIX + json.dumps({"id": req_id, "name": name, "args": payload}) + "\\n")
        sys.stdout.flush()
        while True:
            line = sys.stdin.readline()
            if not line:
                raise RuntimeError("Saluran RPC tertutup")
            line = line.rstrip("\\r\\n")
            if line.startswith(_RES_PREFIX):
                msg = json.loads(line[len(_RES_PREFIX):])
                if msg.get("id") == req_id:
                    if msg.get("error"):
                        raise RuntimeError(msg["error"])
                    return msg.get("result")

    def __getattr__(self, name):
        def _caller(args=None, **kwargs):
            return self.call(name, args, **kwargs)
        return _caller

tools = _NrozTools()
nroz = tools
_ns = {"__name__": "__main__", "tools": tools, "nroz": nroz}
exec(compile(${JSON.stringify(userCode)}, "<execute_code_rpc>", "exec"), _ns)
`.trim();
}

async function toolExecuteCodeRpc(args = {}) {
  const language = String(args.language || "javascript").trim().toLowerCase();
  const code = String(args.code || "");
  const executeTool = args._executeTool;
  const sessionId = String(args.sessionId || "default");

  if (!code.trim()) {
    return "❌ Parameter 'code' wajib diisi.";
  }
  if (!["javascript", "js", "python", "py"].includes(language)) {
    return "❌ Parameter 'language' harus 'javascript' atau 'python'.";
  }
  if (typeof executeTool !== "function") {
    return "❌ Internal RPC router belum terpasang.";
  }

  const isJs = language === "javascript" || language === "js";
  const token = crypto.randomBytes(8).toString("hex");
  const reqPrefix = `__NROZ_RPC_REQ_${token}__:`;
  const resPrefix = `__NROZ_RPC_RES_${token}__:`;
  const maxCalls = Math.min(Math.max(Number(args.max_tool_calls) || DEFAULT_MAX_RPC_CALLS, 1), 60);
  const timeoutMs = Math.min(Math.max((Number(args.timeout_seconds) || 120) * 1000, 5000), 300_000);

  const harness = isJs ? buildNodeHarness(code, token) : buildPythonHarness(code, token);
  const bin = isJs ? "node" : "python3";
  const binArgs = isJs ? ["-e", harness] : ["-u", "-c", harness];

  let child;
  if (args._localExecForTest) {
    child = spawn(bin, binArgs, {
      cwd: args.cwd || process.cwd(),
      stdio: ["pipe", "pipe", "pipe"]
    });
  } else {
    const containerName = await ensureSandboxAsync(sessionId);
    const sbCwd = toSandboxCwd(args.cwd || "/workspace");
    child = spawn(
      "docker",
      [
        "exec",
        "-i",
        "-w",
        sbCwd,
        "-e",
        "PATH=/root/.local/bin:/opt/shared/bin:/opt/shared/pyuser/bin:/opt/shared/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        containerName,
        bin,
        ...binArgs
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
  }

  let userStdout = "";
  let userStderr = "";
  let lineRemainder = "";
  let rpcCount = 0;
  let timedOut = false;
  const inflightRpc = new Set();

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch (_) {}
    }, timeoutMs);

    const handleLine = (line) => {
      if (!line.startsWith(reqPrefix)) {
        userStdout += line + "\n";
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(line.slice(reqPrefix.length));
      } catch (e) {
        return;
      }

      const { id, name, args: callArgs } = parsed;
      const p = (async () => {
        rpcCount++;
        if (rpcCount > maxCalls) {
          return { id, error: `Batas maksimal panggilan RPC (${maxCalls}) dalam 1 skrip terlampaui.` };
        }
        if (BLOCKED_RPC_TOOLS.has(name)) {
          return { id, error: `Tool '${name}' tidak diizinkan dipanggil dari dalam skrip RPC.` };
        }
        try {
          const result = await executeTool(name, callArgs || {}, {
            sessionId,
            chatId: args.chatId,
            threadId: args.threadId,
            client: args.client,
            model: args.model,
            bot: args.bot,
            onMediaSent: args.onMediaSent
          });
          return { id, result };
        } catch (err) {
          return { id, error: err.message };
        }
      })();

      inflightRpc.add(p);
      p.then((reply) => {
        inflightRpc.delete(p);
        try {
          if (!child.killed) {
            child.stdin.write(`${resPrefix}${JSON.stringify(reply)}\n`);
          }
        } catch (_) {}
      });
    };

    child.stdout.on("data", (chunk) => {
      lineRemainder += chunk.toString("utf-8");
      let nl;
      while ((nl = lineRemainder.indexOf("\n")) !== -1) {
        const line = lineRemainder.slice(0, nl).replace(/\r$/, "");
        lineRemainder = lineRemainder.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      userStderr += chunk.toString("utf-8");
    });

    child.stdin.on("error", () => {});

    child.on("close", async (exitCode) => {
      clearTimeout(timer);
      if (lineRemainder) {
        handleLine(lineRemainder);
        lineRemainder = "";
      }
      if (inflightRpc.size > 0) {
        await Promise.allSettled(Array.from(inflightRpc));
      }

      if (timedOut) {
        resolve(`⏱️ Skrip execute_code_rpc dihentikan karena melebihi batas ${Math.round(timeoutMs / 1000)} detik (${rpcCount} panggilan tool dieksekusi).`);
        return;
      }

      const combined = [userStdout.trim(), userStderr.trim() ? `[stderr]\n${userStderr.trim()}` : ""]
        .filter(Boolean)
        .join("\n\n");

      const header = `⚡ [Programmatic Tool Calling selesai — ${rpcCount} tool dipanggil dalam 1 ronde]`;
      if (exitCode !== 0) {
        resolve(
          truncateWithSpill(`❌ ${header} (exit code ${exitCode}):\n${combined || "(tanpa output)"}`, {
            sessionId,
            label: "rpc_err"
          })
        );
        return;
      }

      resolve(
        truncateWithSpill(`${header}\n${combined || "(Skrip selesai tanpa output teks)"}`, {
          sessionId,
          label: "rpc_out"
        })
      );
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(`❌ Gagal menjalankan execute_code_rpc: ${err.message}`);
    });
  });
}

module.exports = { toolExecuteCodeRpc, BLOCKED_RPC_TOOLS };
