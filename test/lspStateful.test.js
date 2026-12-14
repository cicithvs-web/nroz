const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { executeTool } = require("../agentTools");
const { getSessionWorkspace } = require("../sandboxManager");
const {
  getAllLspServerConfigs,
  detectLanguageForFile,
  getLspStatus,
  shutdownSessionLsp,
  clearCommandProbeCache
} = require("../lib/lspManager");

test("Stateful LSP Manager: built-in multi-language configs & custom NROZ_LSP_CONFIG daemon lifecycle + auto-sync", async () => {
  const sid = `test_lsp_cfg_${process.pid}_${Date.now()}`;
  const ws = getSessionWorkspace(sid);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-lsp-mock-"));
  const mockServerScript = path.join(tmpDir, "mock-lsp.js");
  const cfgFile = path.join(tmpDir, "lsp_servers.json");
  const prevEnv = process.env.NROZ_LSP_CONFIG;

  // Mock JSON-RPC 2.0 stdio LSP server untuk bahasa kustom `.toy` (menguji ekstensi config & stateful didChange)
  fs.writeFileSync(
    mockServerScript,
    `#!/usr/bin/env node
const docs = new Map();
let buf = Buffer.alloc(0);
function send(obj) {
  const s = JSON.stringify(obj);
  process.stdout.write("Content-Length: " + Buffer.byteLength(s, "utf8") + "\\r\\n\\r\\n" + s);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const hdr = buf.subarray(0, idx).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) break;
    const len = Number(m[1]);
    const end = idx + 4 + len;
    if (buf.length < end) break;
    const msg = JSON.parse(buf.subarray(idx + 4, end).toString("utf8"));
    buf = buf.subarray(end);

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          capabilities: {
            hoverProvider: true,
            definitionProvider: true,
            referencesProvider: true,
            documentSymbolProvider: true,
            diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false }
          }
        }
      });
    } else if (msg.method === "textDocument/didOpen") {
      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text);
    } else if (msg.method === "textDocument/didChange") {
      const last = msg.params.contentChanges[msg.params.contentChanges.length - 1];
      docs.set(msg.params.textDocument.uri, last.text);
    } else if (msg.method === "textDocument/hover") {
      const text = docs.get(msg.params.textDocument.uri) || "";
      const hasV2 = text.includes("v2");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { contents: { kind: "markdown", value: hasV2 ? "\`\`\`toy\\nfn greet(): v2_string\\n\`\`\`" : "\`\`\`toy\\nfn greet(): v1_string\\n\`\`\`" } }
      });
    } else if (msg.method === "textDocument/diagnostic") {
      const text = docs.get(msg.params.textDocument.uri) || "";
      const items = text.includes("BROKEN_TOY")
        ? [{ severity: 1, code: "TOY001", message: "Broken toy token detected", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }]
        : [];
      send({ jsonrpc: "2.0", id: msg.id, result: { kind: "full", items } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`,
    "utf-8"
  );
  fs.chmodSync(mockServerScript, 0o755);

  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      servers: {
        toylang: {
          label: "ToyLang LSP",
          extensions: [".toy"],
          command: process.execPath,
          args: [mockServerScript],
          rootMarkers: ["toy.toml"]
        }
      }
    }),
    "utf-8"
  );

  try {
    process.env.NROZ_LSP_CONFIG = cfgFile;
    clearCommandProbeCache();

    // 1. Bahasa bawaan (TS, Python, Go, Rust) + bahasa kustom `toylang` terdaftar
    const all = getAllLspServerConfigs();
    assert.ok(all.typescript && all.python && all.go && all.rust && all.toylang);
    assert.equal(detectLanguageForFile("/workspace/main.go").id, "go");
    assert.equal(detectLanguageForFile("/workspace/lib.rs").id, "rust");
    assert.equal(detectLanguageForFile("/workspace/demo.toy").id, "toylang");

    // 2. Uji daemon stateful + auto-sync didChange saat file diedit lewat tool `edit`
    fs.mkdirSync(path.join(ws, "work", "toyproj"), { recursive: true });
    fs.writeFileSync(path.join(ws, "work", "toyproj", "toy.toml"), "[pkg]\nname='demo'\n");
    await executeTool(
      "write",
      { file_path: "/workspace/work/toyproj/main.toy", content: "fn greet() { return v1; }\n" },
      { sessionId: sid }
    );

    const hover1 = await executeTool(
      "code_intel",
      { action: "hover", path: "/workspace/work/toyproj/main.toy", line: 1, character: 4, _forceHostExec: true },
      { sessionId: sid }
    );
    assert.match(hover1, /\[lsp:toylang\]/);
    assert.match(hover1, /v1_string/);

    const status1 = getLspStatus(sid);
    assert.equal(status1.length, 1);
    const pid1 = status1[0].pid;

    // Edit file via tool `edit` -> auto-sync ke daemon stateful yang SAMA (tanpa spawn ulang!)
    await executeTool("read", { file_path: "/workspace/work/toyproj/main.toy" }, { sessionId: sid });
    await executeTool(
      "edit",
      {
        file_path: "/workspace/work/toyproj/main.toy",
        old_string: "return v1;",
        new_string: "return v2; // BROKEN_TOY"
      },
      { sessionId: sid }
    );

    const hover2 = await executeTool(
      "code_intel",
      { action: "hover", path: "/workspace/work/toyproj/main.toy", line: 1, character: 4, _forceHostExec: true },
      { sessionId: sid }
    );
    assert.match(hover2, /v2_string/);

    const diag2 = await executeTool(
      "code_intel",
      { action: "diagnostics", path: "/workspace/work/toyproj/main.toy", _forceHostExec: true },
      { sessionId: sid }
    );
    assert.match(diag2, /\[lsp:toylang\]/);
    assert.match(diag2, /TOY001.*Broken toy token detected/);

    const status2 = getLspStatus(sid);
    assert.equal(status2.length, 1);
    assert.equal(status2[0].pid, pid1, "Daemon Stateful LSP harus direuse dengan PID yang sama");

    const statusText = await executeTool("code_intel", { action: "status" }, { sessionId: sid });
    assert.match(statusText, /Stateful LSP Aktif/);
    assert.match(statusText, /toylang/);

    await shutdownSessionLsp(sid);
    assert.equal(getLspStatus(sid).length, 0);
  } finally {
    await shutdownSessionLsp(sid);
    if (prevEnv === undefined) delete process.env.NROZ_LSP_CONFIG;
    else process.env.NROZ_LSP_CONFIG = prevEnv;
    clearCommandProbeCache();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
