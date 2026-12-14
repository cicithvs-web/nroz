/**
 * tools/codeIntel.js — Semantic Code Intelligence & Cross-File Diagnostics (`code_intel`)
 *
 * Menutup celah navigasi simbol & pengecekan tipe lintas-file ala Claude Code / Codex / LSP:
 *   1. `symbols`     : Ekstraksi outline simbol AST (class, method, function, interface, type, enum, export)
 *                      beserta rentang baris presisi (`Lstart-Lend`) untuk 1 file maupun peta simbol 1 folder repo.
 *   2. `definition`  : Melompat langsung ke deklarasi asli sebuah simbol (`go-to-definition` berbasis AST TS/JS & Python).
 *   3. `references`  : Mencari seluruh pemakaian kata-utuh simbol lintas repo & mengelompokkannya ke
 *                      `[DEFINITION]`, `[IMPORT/EXPORT]`, dan `[USAGE]`.
 *   4. `diagnostics` : Pengecekan tipe & semantik LINTAS FILE (`tsc --noEmit` via TypeScript Program API +
 *                      pemeriksa AST/import Python) untuk menangkap bug argumen, tipe meleset, & export hilang!
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { truncate, toSandboxPath, resolveFilePath, isSensitiveFile } = require("./common");
const { getTypeScriptCompiler } = require("./files");
const { isSandboxRunning, getSafeContainerName } = require("../sandboxManager.js");
const {
  getLspClientForFile,
  getLspStatus,
  getAllLspServerConfigs
} = require("../lib/lspManager.js");

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".memory",
  ".bg",
  ".worktrees",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".cache",
  "venv",
  ".venv"
]);

const JS_TS_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
const CODE_EXTS = new Set([
  ...JS_TS_EXTS,
  ".py",
  ".go",
  ".rs",
  ".java",
  ".rb",
  ".php",
  ".sh",
  ".bash"
]);

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        error: err
      });
    });
  });
}

// ============================================================
// 1. AST SYMBOL EXTRACTOR (TS/JS Compiler API + Python AST)
// ============================================================

function extractTsJsSymbols(filePath, content) {
  const ts = getTypeScriptCompiler();
  if (!ts) return extractRegexFallbackSymbols(content);

  const ext = path.extname(filePath).toLowerCase();
  const scriptKind =
    ext === ".tsx"
      ? ts.ScriptKind.TSX
      : ext === ".jsx"
      ? ts.ScriptKind.JSX
      : ext === ".js" || ext === ".cjs" || ext === ".mjs"
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(path.basename(filePath), content, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols = [];

  const lineRange = (node) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    return { startLine: start, endLine: end };
  };

  const hasExportModifier = (node) => {
    if (!node.modifiers) return false;
    return node.modifiers.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword
    );
  };

  const formatParams = (params) => {
    if (!params || params.length === 0) return "()";
    const names = params.map((p) => {
      try {
        return p.getText(sf).replace(/\s+/g, " ").slice(0, 36);
      } catch (_) {
        return "arg";
      }
    });
    return `(${names.join(", ")})`;
  };

  const visit = (node, parentClass = null) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const { startLine, endLine } = lineRange(node);
      symbols.push({
        kind: "function",
        name: node.name.text,
        signature: `${node.name.text}${formatParams(node.parameters)}`,
        exported: hasExportModifier(node),
        startLine,
        endLine
      });
      return;
    }

    if (ts.isClassDeclaration(node) && node.name) {
      const clsName = node.name.text;
      const { startLine, endLine } = lineRange(node);
      symbols.push({
        kind: "class",
        name: clsName,
        signature: `class ${clsName}`,
        exported: hasExportModifier(node),
        startLine,
        endLine
      });
      for (const member of node.members || []) {
        if (
          (ts.isMethodDeclaration(member) ||
            ts.isGetAccessorDeclaration(member) ||
            ts.isSetAccessorDeclaration(member)) &&
          member.name
        ) {
          const mName = member.name.getText(sf);
          const mr = lineRange(member);
          symbols.push({
            kind: "method",
            name: mName,
            parent: clsName,
            signature: `${clsName}.${mName}${formatParams(member.parameters)}`,
            exported: false,
            startLine: mr.startLine,
            endLine: mr.endLine
          });
        } else if (ts.isConstructorDeclaration(member)) {
          const mr = lineRange(member);
          symbols.push({
            kind: "constructor",
            name: "constructor",
            parent: clsName,
            signature: `${clsName}.constructor${formatParams(member.parameters)}`,
            exported: false,
            startLine: mr.startLine,
            endLine: mr.endLine
          });
        }
      }
      return;
    }

    if (ts.isInterfaceDeclaration(node) && node.name) {
      const { startLine, endLine } = lineRange(node);
      symbols.push({
        kind: "interface",
        name: node.name.text,
        signature: `interface ${node.name.text}`,
        exported: hasExportModifier(node),
        startLine,
        endLine
      });
      return;
    }

    if (ts.isTypeAliasDeclaration(node) && node.name) {
      const { startLine, endLine } = lineRange(node);
      symbols.push({
        kind: "type",
        name: node.name.text,
        signature: `type ${node.name.text}`,
        exported: hasExportModifier(node),
        startLine,
        endLine
      });
      return;
    }

    if (ts.isEnumDeclaration(node) && node.name) {
      const { startLine, endLine } = lineRange(node);
      symbols.push({
        kind: "enum",
        name: node.name.text,
        signature: `enum ${node.name.text}`,
        exported: hasExportModifier(node),
        startLine,
        endLine
      });
      return;
    }

    if (ts.isVariableStatement(node) && !parentClass) {
      const isExp = hasExportModifier(node);
      for (const decl of node.declarationList.declarations || []) {
        if (!ts.isIdentifier(decl.name)) continue;
        const varName = decl.name.text;
        const init = decl.initializer;
        const { startLine, endLine } = lineRange(decl);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          symbols.push({
            kind: "function",
            name: varName,
            signature: `${varName}${formatParams(init.parameters)}`,
            exported: isExp,
            startLine,
            endLine
          });
        } else if (isExp || /^[A-Z][A-Z0-9_]{2,}$/.test(varName)) {
          symbols.push({
            kind: "const",
            name: varName,
            signature: varName,
            exported: isExp,
            startLine,
            endLine
          });
        }
      }
      return;
    }

    // Deteksi CommonJS `module.exports = { a, b }` untuk menandai simbol yang di-export
    if (
      ts.isExpressionStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const leftText = node.expression.left.getText(sf).trim();
      if (leftText === "module.exports" && ts.isObjectLiteralExpression(node.expression.right)) {
        const exportedNames = new Set();
        for (const prop of node.expression.right.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) exportedNames.add(prop.name.text);
          else if (ts.isPropertyAssignment(prop) && prop.name) exportedNames.add(prop.name.getText(sf));
        }
        for (const s of symbols) {
          if (exportedNames.has(s.name)) s.exported = true;
        }
      }
    }
  };

  ts.forEachChild(sf, (node) => visit(node, null));
  return symbols;
}

const PYTHON_AST_SYMBOLS_SCRIPT = `
import ast, json, sys

path = sys.argv[1]
src = open(path, "r", encoding="utf-8", errors="replace").read()
try:
    tree = ast.parse(src, filename=path)
except SyntaxError as e:
    print(json.dumps({"error": f"SyntaxError baris {e.lineno}: {e.msg}"}))
    sys.exit(0)

out = []
def fmt_args(args_obj):
    names = [a.arg for a in getattr(args_obj, "args", [])]
    if getattr(args_obj, "vararg", None):
        names.append("*" + args_obj.vararg.arg)
    if getattr(args_obj, "kwarg", None):
        names.append("**" + args_obj.kwarg.arg)
    return "(" + ", ".join(names[:8]) + ")"

for node in tree.body:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        kind = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
        out.append({
            "kind": "function",
            "name": node.name,
            "signature": f"{kind} {node.name}{fmt_args(node.args)}",
            "exported": not node.name.startswith("_"),
            "startLine": node.lineno,
            "endLine": getattr(node, "end_lineno", node.lineno)
        })
    elif isinstance(node, ast.ClassDef):
        out.append({
            "kind": "class",
            "name": node.name,
            "signature": f"class {node.name}",
            "exported": not node.name.startswith("_"),
            "startLine": node.lineno,
            "endLine": getattr(node, "end_lineno", node.lineno)
        })
        for sub in node.body:
            if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                out.append({
                    "kind": "method",
                    "name": sub.name,
                    "parent": node.name,
                    "signature": f"{node.name}.{sub.name}{fmt_args(sub.args)}",
                    "exported": False,
                    "startLine": sub.lineno,
                    "endLine": getattr(sub, "end_lineno", sub.lineno)
                })
    elif isinstance(node, ast.Assign):
        for t in node.targets:
            if isinstance(t, ast.Name) and t.id.isupper() and len(t.id) >= 3:
                out.append({
                    "kind": "const",
                    "name": t.id,
                    "signature": t.id,
                    "exported": True,
                    "startLine": node.lineno,
                    "endLine": getattr(node, "end_lineno", node.lineno)
                })

print(json.dumps({"symbols": out}))
`.trim();

async function extractPythonSymbols(filePath) {
  const res = await execFileAsync("python3", ["-c", PYTHON_AST_SYMBOLS_SCRIPT, filePath], { timeout: 6000 });
  if (!res.ok || !res.stdout.trim()) return { symbols: [] };
  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (parsed.error) return { symbols: [], syntaxError: parsed.error };
    return { symbols: parsed.symbols || [] };
  } catch (_) {
    return { symbols: [] };
  }
}

function extractRegexFallbackSymbols(content) {
  const lines = String(content || "").split(/\r?\n/);
  const symbols = [];
  const patterns = [
    { kind: "function", re: /^\s*(?:export\s+)?(?:pub\s+)?(?:async\s+)?(?:function|func|fn|def)\s+([A-Za-z_][A-Za-z0-9_]*)/ },
    { kind: "class", re: /^\s*(?:export\s+)?(?:pub\s+)?(?:class|struct|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/ },
    { kind: "section", re: /^(#{1,3})\s+(.+)$/ }
  ];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    for (const p of patterns) {
      const m = p.re.exec(ln);
      if (m) {
        const name = p.kind === "section" ? m[2].trim() : m[1];
        symbols.push({
          kind: p.kind,
          name,
          signature: ln.trim().slice(0, 80),
          exported: /\b(?:export|pub)\b/.test(ln),
          startLine: i + 1,
          endLine: i + 1
        });
        break;
      }
    }
  }
  return symbols;
}

async function extractFileSymbols(fullPath) {
  if (isSensitiveFile(fullPath)) return { symbols: [] };
  const ext = path.extname(fullPath).toLowerCase();
  if (ext === ".py") {
    return await extractPythonSymbols(fullPath);
  }
  const content = await fsp.readFile(fullPath, "utf-8");
  if (JS_TS_EXTS.has(ext)) {
    return { symbols: extractTsJsSymbols(fullPath, content) };
  }
  return { symbols: extractRegexFallbackSymbols(content) };
}

async function collectCodeFiles(rootDir, maxFiles = 60) {
  const out = [];
  const walk = async (dir) => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue;
        await walk(full);
      } else if (e.isFile() && CODE_EXTS.has(path.extname(e.name).toLowerCase()) && !isSensitiveFile(full)) {
        out.push(full);
      }
    }
  };
  await walk(rootDir);
  return out;
}

// ============================================================
// 2. CANDIDATE WORD SEARCH VIA RIPGREP + FALLBACK
// ============================================================

function findWordMatchesWithRg(rootPath, symbol, maxMatches = 120) {
  return new Promise((resolve) => {
    let isDir = true;
    try {
      isDir = fs.statSync(rootPath).isDirectory();
    } catch (_) {}
    const cwd = isDir ? rootPath : path.dirname(rootPath);
    const args = [
      "--json",
      "--no-follow",
      isDir ? "--no-ignore-parent" : "--no-ignore",
      "--hidden",
      "--word-regexp",
      "--max-filesize",
      "2M"
    ];
    if (isDir) {
      const base = path.basename(rootPath);
      for (const d of IGNORED_DIRS) {
        if (d !== base) args.push("--glob", `!**/${d}/**`);
      }
    }
    args.push("--glob", "!**/.env", "--glob", "!**/.env.*", "--", symbol, rootPath);

    let child;
    try {
      child = spawn("rg", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (_) {
      return resolve(null);
    }

    const hits = [];
    let rem = "";
    let failed = false;
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (_) {}
    }, 12_000);

    const handleLine = (line) => {
      if (!line) return;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === "match") {
          const fp = msg.data?.path?.text;
          if (!fp || isSensitiveFile(fp)) return;
          hits.push({
            fullPath: fp,
            lineNumber: Number(msg.data?.line_number) || 1,
            lineText: String(msg.data?.lines?.text || "").replace(/\r?\n$/, "")
          });
          if (hits.length >= maxMatches) {
            try { child.kill("SIGTERM"); } catch (_) {}
          }
        }
      } catch (_) {}
    };

    child.stdout.on("data", (c) => {
      rem += c.toString("utf-8");
      let nl;
      while ((nl = rem.indexOf("\n")) !== -1) {
        handleLine(rem.slice(0, nl));
        rem = rem.slice(nl + 1);
      }
    });
    child.on("error", () => {
      failed = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (failed) return;
      if (rem) handleLine(rem);
      resolve(hits);
    });
  });
}

async function findWordMatchesFallback(rootPath, symbol, maxMatches = 120) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`);
  const stat = await fsp.stat(rootPath);
  const files = stat.isFile() ? [rootPath] : await collectCodeFiles(rootPath, 200);
  const hits = [];
  for (const fp of files) {
    if (hits.length >= maxMatches || isSensitiveFile(fp)) continue;
    try {
      const txt = await fsp.readFile(fp, "utf-8");
      const lines = txt.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push({ fullPath: fp, lineNumber: i + 1, lineText: lines[i] });
          if (hits.length >= maxMatches) break;
        }
      }
    } catch (_) {}
  }
  return hits;
}

async function findSymbolOccurrences(rootPath, symbol, maxMatches = 120) {
  const rgHits = await findWordMatchesWithRg(rootPath, symbol, maxMatches);
  if (rgHits !== null) return rgHits;
  return await findWordMatchesFallback(rootPath, symbol, maxMatches);
}

// ============================================================
// 3. PROJECT-WIDE CROSS-FILE DIAGNOSTICS (TS/JS + PYTHON)
// ============================================================

const TS_PROGRAM_DIAG_RUNNER = `
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const explicitTs = process.argv[1];
const targetPath = process.argv[2];
const checkJs = process.argv[3] === "1";
const isDir = fs.statSync(targetPath).isDirectory();
const baseDir = isDir ? targetPath : path.dirname(targetPath);
const stopDir = process.argv[4] || baseDir;

function isTsProgramApi(mod) {
  return Boolean(mod && typeof mod.createProgram === "function" && typeof mod.getPreEmitDiagnostics === "function");
}

function loadTypeScript(startDir, limitDir, fallbackPath) {
  let cur = startDir;
  while (true) {
    const localCandidate = path.join(cur, "node_modules", "typescript");
    if (fs.existsSync(localCandidate)) {
      try {
        const mod = require(localCandidate);
        if (isTsProgramApi(mod)) return mod;
      } catch (_) {}
    }
    if (cur === limitDir || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  const candidates = [
    fallbackPath,
    "/opt/shared/npm/lib/node_modules/typescript",
    "/opt/shared/lib/node_modules/typescript",
    "/usr/local/lib/node_modules/typescript",
    "/usr/lib/node_modules/typescript",
    "typescript"
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const mod = require(c);
      if (isTsProgramApi(mod)) return mod;
    } catch (_) {}
  }
  return null;
}

function findConfig(startDir, limitDir) {
  let cur = startDir;
  while (true) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const p = path.join(cur, name);
      if (fs.existsSync(p)) return p;
    }
    if (cur === limitDir || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  return null;
}

function collectDiskSourceFiles(target, targetIsDir, forceCheckJs) {
  const skip = new Set([".git", "node_modules", ".memory", ".bg", ".worktrees", "dist", "build", ".next"]);
  const tsFiles = [];
  const jsFiles = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(full);
      } else if (/\\.(ts|tsx|mts|cts)$/i.test(e.name) && !e.name.endsWith(".d.ts")) {
        tsFiles.push(full);
      } else if (/\\.(js|jsx|mjs|cjs)$/i.test(e.name)) {
        jsFiles.push(full);
      }
    }
  };
  if (targetIsDir) {
    walk(target);
    if (tsFiles.length > 0) {
      return {
        fileNames: forceCheckJs ? [...tsFiles, ...jsFiles] : tsFiles,
        useCheckJs: forceCheckJs
      };
    }
    if (jsFiles.length > 0) {
      return { fileNames: jsFiles, useCheckJs: true };
    }
    return { fileNames: [], useCheckJs: forceCheckJs };
  }
  if (/\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(target) && !target.endsWith(".d.ts")) {
    return {
      fileNames: [target],
      useCheckJs: forceCheckJs || /\\.(js|jsx|mjs|cjs)$/i.test(target)
    };
  }
  return { fileNames: [], useCheckJs: forceCheckJs };
}

function findTscBinary(startDir, limitDir) {
  let cur = startDir;
  while (true) {
    const localBin = path.join(cur, "node_modules", ".bin", "tsc");
    if (fs.existsSync(localBin)) return localBin;
    if (cur === limitDir || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  for (const c of ["/opt/shared/npm/bin/tsc", "/opt/shared/bin/tsc", "/usr/local/bin/tsc", "/usr/bin/tsc"]) {
    if (fs.existsSync(c)) return c;
  }
  return "tsc";
}

if (!isDir && !(/\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(targetPath) && !targetPath.endsWith(".d.ts"))) {
  console.log(JSON.stringify({ configFile: null, filesChecked: 0, totalErrors: 0, diagnostics: [] }));
  process.exit(0);
}

const configFile = findConfig(baseDir, stopDir);
const ts = loadTypeScript(baseDir, stopDir, explicitTs);

if (!ts) {
  const tscBin = findTscBinary(baseDir, stopDir);
  const verCheck = spawnSync(tscBin, ["--version"], { encoding: "utf-8" });
  if (verCheck.error || verCheck.status !== 0) {
    process.exit(2);
  }

  let execCwd = baseDir;
  let tscArgs;
  let fallbackFileCount = 0;

  if (configFile) {
    execCwd = path.dirname(configFile);
    tscArgs = [
      "-p",
      configFile,
      "--noEmit",
      "--pretty",
      "false",
      "--skipLibCheck",
      "--listFiles",
      ...(checkJs ? ["--allowJs", "--checkJs"] : [])
    ];
  } else {
    const collected = collectDiskSourceFiles(targetPath, isDir, checkJs);
    if (collected.fileNames.length === 0) {
      console.log(JSON.stringify({ configFile: null, filesChecked: 0, totalErrors: 0, diagnostics: [] }));
      process.exit(0);
    }
    fallbackFileCount = collected.fileNames.length;
    tscArgs = [
      "--noEmit",
      "--pretty",
      "false",
      "--skipLibCheck",
      "--target",
      "es2022",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--jsx",
      "react-jsx",
      "--esModuleInterop",
      "--resolveJsonModule",
      "--allowJs",
      ...(collected.useCheckJs ? ["--checkJs"] : []),
      "--listFiles",
      ...collected.fileNames
    ];
  }

  const res = spawnSync(tscBin, tscArgs, { cwd: execCwd, encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
  if (res.error) {
    process.exit(2);
  }

  const combined = (res.stdout || "") + "\\n" + (res.stderr || "");
  const rawLines = combined.split(/\\r?\\n/);
  const diags = [];
  const listedFiles = new Set();
  let lastDiag = null;
  let noInputs = false;

  for (const rawLine of rawLines) {
    if (!rawLine) continue;
    const m = /^(.+?)\\((\\d+),(\\d+)\\):\\s+(error|warning)\\s+TS(\\d+):\\s+(.*)$/.exec(rawLine);
    if (m) {
      lastDiag = {
        code: Number(m[5]),
        category: m[4] === "warning" ? 0 : 1,
        file: path.resolve(execCwd, m[1].trim()),
        line: Number(m[2]),
        col: Number(m[3]),
        message: m[6]
      };
      diags.push(lastDiag);
      continue;
    }
    const gm = /^(?:error|warning)\\s+TS(\\d+):\\s+(.*)$/.exec(rawLine);
    if (gm) {
      if (gm[1] === "18003") {
        noInputs = true;
        lastDiag = null;
      } else {
        lastDiag = {
          code: Number(gm[1]),
          category: rawLine.startsWith("warning") ? 0 : 1,
          file: null,
          line: null,
          col: null,
          message: gm[2]
        };
        diags.push(lastDiag);
      }
      continue;
    }
    if (lastDiag && /^\\s{2,}\\S/.test(rawLine)) {
      lastDiag.message += " " + rawLine.trim();
      continue;
    }
    lastDiag = null;
    const trimmed = rawLine.trim();
    if (
      !/^\\s/.test(rawLine) &&
      trimmed.startsWith("/") &&
      !trimmed.includes("/node_modules/") &&
      !trimmed.endsWith(".d.ts") &&
      /\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(trimmed)
    ) {
      listedFiles.add(trimmed);
    }
  }

  const filesChecked = noInputs ? 0 : (listedFiles.size || (configFile ? 0 : fallbackFileCount));
  const filtered = !isDir
    ? diags.filter((d) => !d.file || path.resolve(d.file) === path.resolve(targetPath))
    : diags;

  console.log(JSON.stringify({
    configFile,
    filesChecked,
    totalErrors: filtered.length,
    diagnostics: filtered.slice(0, 50)
  }));
  process.exit(0);
}

let fileNames = [];
let options = {
  noEmit: true,
  allowJs: true,
  checkJs,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  jsx: ts.JsxEmit.ReactJSX,
  skipLibCheck: true,
  esModuleInterop: true,
  resolveJsonModule: true
};

if (configFile) {
  const readRes = ts.readConfigFile(configFile, ts.sys.readFile);
  if (!readRes.error) {
    const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, path.dirname(configFile));
    fileNames = parsed.fileNames;
    options = { ...parsed.options, noEmit: true, skipLibCheck: true };
    if (checkJs) {
      options.allowJs = true;
      options.checkJs = true;
    }
  }
}

if (fileNames.length === 0) {
  const collected = collectDiskSourceFiles(targetPath, isDir, checkJs);
  fileNames = collected.fileNames;
  if (collected.useCheckJs) {
    options.allowJs = true;
    options.checkJs = true;
  }
}

if (fileNames.length === 0) {
  console.log(JSON.stringify({ configFile, filesChecked: 0, diagnostics: [] }));
  process.exit(0);
}

const program = ts.createProgram(fileNames, options);
const allDiagnostics = ts.getPreEmitDiagnostics(program);

// Jika user menargetkan 1 file spesifik, utamakan diagnostik dari file tersebut
const filtered = !isDir
  ? allDiagnostics.filter((d) => !d.file || path.resolve(d.file.fileName) === path.resolve(targetPath))
  : allDiagnostics;

const items = filtered.slice(0, 50).map((d) => {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
  let file = null;
  let line = null;
  let col = null;
  if (d.file && typeof d.start === "number") {
    file = d.file.fileName;
    const pos = d.file.getLineAndCharacterOfPosition(d.start);
    line = pos.line + 1;
    col = pos.character + 1;
  }
  return { code: d.code, category: d.category, file, line, col, message: msg };
});

console.log(JSON.stringify({
  configFile,
  filesChecked: fileNames.length,
  totalErrors: filtered.length,
  diagnostics: items
}));
`.trim();

const PYTHON_PROJECT_DIAG_SCRIPT = `
import ast, json, os, sys

target = sys.argv[1]
skip = {".git", "node_modules", ".memory", ".bg", ".worktrees", "__pycache__", "venv", ".venv", "dist", "build"}
py_files = []

if os.path.isfile(target):
    if target.endswith(".py"):
        py_files.append(target)
else:
    for root, dirs, files in os.walk(target):
        dirs[:] = [d for d in dirs if d not in skip and not os.path.islink(os.path.join(root, d))]
        for f in sorted(files):
            if f.endswith(".py"):
                fp = os.path.join(root, f)
                if not os.path.islink(fp):
                    py_files.append(fp)

issues = []
base_dir = target if os.path.isdir(target) else os.path.dirname(target)

def module_exists(base, mod_name, cur_dir):
    parts = mod_name.split(".")
    for root_candidate in (cur_dir, base):
        cand_py = os.path.join(root_candidate, *parts) + ".py"
        cand_pkg = os.path.join(root_candidate, *parts, "__init__.py")
        if os.path.exists(cand_py) or os.path.exists(cand_pkg):
            return True
    return None

for fp in py_files[:120]:
    try:
        src = open(fp, "r", encoding="utf-8", errors="replace").read()
        tree = ast.parse(src, filename=fp)
    except SyntaxError as e:
        issues.append({"file": fp, "line": e.lineno or 1, "code": "PY-SYNTAX", "message": e.msg})
        continue

    cur_dir = os.path.dirname(fp)
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.level and node.level >= 1:
            up_dir = cur_dir
            for _ in range(node.level - 1):
                up_dir = os.path.dirname(up_dir)
            if node.module:
                if not module_exists(base_dir, node.module, up_dir):
                    issues.append({
                        "file": fp,
                        "line": node.lineno,
                        "code": "PY-IMPORT",
                        "message": f"Relative import '.{node.module}' tidak ditemukan di disk"
                    })

print(json.dumps({"filesChecked": len(py_files), "issues": issues[:40]}))
`.trim();

function resolveTsModulePath() {
  const candidates = [
    path.join(__dirname, "..", "node_modules", "typescript"),
    path.join(__dirname, "..", "remotion-engine", "node_modules", "typescript"),
    "/opt/shared/lib/node_modules/typescript",
    "/usr/local/lib/node_modules/typescript"
  ];
  for (const c of candidates) {
    try {
      return require.resolve(c);
    } catch (_) {}
  }
  try {
    return require.resolve("typescript");
  } catch (_) {
    return null;
  }
}

const LSP_SYMBOL_KIND_NAMES = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "var",
  14: "const",
  22: "enumMember",
  23: "struct",
  26: "type"
};

function formatLspBadge(client) {
  return `[lsp:${client.langCfg.id}${client.inSandbox ? " · sandbox" : ""}]`;
}

function formatCodeSnippet(hostPath, line1, before = 1, after = 4) {
  try {
    if (!hostPath || isSensitiveFile(hostPath) || !fs.existsSync(hostPath)) return "";
    const lines = fs.readFileSync(hostPath, "utf-8").split(/\r?\n/);
    const idx = Math.max(0, Number(line1) - 1);
    if (idx >= lines.length) return "";
    const sIdx = Math.max(0, idx - before);
    const eIdx = Math.min(lines.length - 1, idx + after);
    const out = [];
    for (let k = sIdx; k <= eIdx; k++) {
      const mark = k === idx ? ">" : " ";
      out.push(`  ${mark} ${String(k + 1).padStart(4, " ")} | ${lines[k].slice(0, 150)}`);
    }
    return out.join("\n");
  } catch (_) {
    return "";
  }
}

function resolveCursorPosition(filePath, args = {}) {
  const lineNum = Number(args.line);
  if (Number.isFinite(lineNum) && lineNum >= 1) {
    const colNum = Number(args.character ?? args.col ?? args.column);
    return {
      line: Math.floor(lineNum),
      character: Number.isFinite(colNum) && colNum >= 1 ? Math.floor(colNum) : 1
    };
  }
  const sym = String(args.symbol || args.query || "").trim();
  if (!sym) return null;
  try {
    if (!fs.statSync(filePath).isFile() || isSensitiveFile(filePath)) return null;
    const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/);
    const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`);
    const importRe = /^\s*(?:import\b|from\b|export\s+\{)/;
    let fallbackMatch = null;
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (!m) continue;
      const pos = { line: i + 1, character: m.index + 1 };
      if (!importRe.test(lines[i])) return pos;
      if (!fallbackMatch) fallbackMatch = pos;
    }
    return fallbackMatch;
  } catch (_) {
    return null;
  }
}

function flattenLspDocumentSymbols(items, parentName = "", out = []) {
  for (const item of items || []) {
    if (!item || !item.name) continue;
    const kind = LSP_SYMBOL_KIND_NAMES[item.kind] || "symbol";
    const range = item.range || item.location?.range;
    const startLine = Number(range?.start?.line ?? 0) + 1;
    const endLine = Number(range?.end?.line ?? range?.start?.line ?? 0) + 1;
    out.push({
      kind,
      name: item.name,
      parent: parentName || item.containerName || null,
      signature: parentName ? `${parentName}.${item.name}` : item.detail ? `${item.name} ${item.detail}` : item.name,
      exported: false,
      startLine,
      endLine
    });
    if (Array.isArray(item.children) && item.children.length > 0) {
      flattenLspDocumentSymbols(item.children, item.name, out);
    }
  }
  return out;
}

function normalizeCodeIntelAction(args = {}) {
  const raw = String(args.action || args.operation || "symbols").trim().toLowerCase();
  if (
    raw === "symbols" ||
    raw === "outline" ||
    raw === "documentsymbol" ||
    raw === "document_symbol" ||
    raw === "workspacesymbol" ||
    raw === "workspace_symbol"
  ) {
    return "symbols";
  }
  if (raw === "definition" || raw === "def" || raw === "gotodefinition" || raw === "go_to_definition") {
    return "definition";
  }
  if (raw === "implementation" || raw === "gotoimplementation" || raw === "go_to_implementation") {
    return "implementation";
  }
  if (raw === "hover" || raw === "type" || raw === "typeinfo") {
    return "hover";
  }
  if (raw === "references" || raw === "refs" || raw === "findreferences" || raw === "find_references") {
    return "references";
  }
  if (raw === "incoming_calls" || raw === "incomingcalls") {
    return "incoming_calls";
  }
  if (raw === "outgoing_calls" || raw === "outgoingcalls") {
    return "outgoing_calls";
  }
  if (raw === "diagnostics" || raw === "typecheck" || raw === "check") {
    return "diagnostics";
  }
  if (raw === "status" || raw === "lsp_status") {
    return "status";
  }
  return raw;
}

function inferProjectSearchRoot(filePath, wsRoot) {
  try {
    if (fs.statSync(filePath).isDirectory()) return filePath;
  } catch (_) {
    return filePath;
  }
  const markers = ["tsconfig.json", "jsconfig.json", "package.json", "pyproject.toml", "setup.py", "go.mod", "Cargo.toml", ".git"];
  let cur = path.dirname(filePath);
  const stop = wsRoot || cur;
  while (true) {
    for (const m of markers) {
      if (fs.existsSync(path.join(cur, m))) return cur;
    }
    if (cur === stop || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  if (wsRoot) {
    const workRoot = path.join(wsRoot, "work");
    if (filePath.startsWith(workRoot + path.sep)) return workRoot;
    return wsRoot;
  }
  return path.dirname(filePath);
}

function extractSymbolAtPosition(filePath, line, character) {
  try {
    if (!fs.statSync(filePath).isFile() || isSensitiveFile(filePath)) return "";
    const lineNum = Number(line);
    if (!Number.isFinite(lineNum) || lineNum < 1) return "";
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split(/\r?\n/);
    if (lineNum > lines.length) return "";
    const textLine = lines[lineNum - 1] || "";
    const col0 = Math.max(0, (Number(character) || 1) - 1);
    const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
    let match;
    let nearest = "";
    let nearestDist = Infinity;
    while ((match = re.exec(textLine)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (col0 >= start && col0 <= end) return match[0];
      const dist = Math.min(Math.abs(col0 - start), Math.abs(col0 - end));
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = match[0];
      }
    }
    return nearest;
  } catch (_) {
    return "";
  }
}

// ============================================================
// MAIN TOOL ENTRY: code_intel / lsp
// ============================================================

async function toolCodeIntel(args = {}) {
  const rawAction = String(args.action || args.operation || "symbols").trim().toLowerCase();
  let action = normalizeCodeIntelAction(args);
  const sessionId = String(args.sessionId || "default");
  const wsGuard = resolveFilePath("/workspace", sessionId);
  const wsRoot = wsGuard.ok ? wsGuard.path : null;

  // --- 0) STATUS (Daftar daemon Stateful LSP aktif & bahasa terkonfigurasi) ---
  if (action === "status") {
    const active = getLspStatus(sessionId);
    const configured = Object.values(getAllLspServerConfigs())
      .map((c) => `${c.id} (${(c.extensions || []).join(", ")})`)
      .join("; ");
    if (active.length === 0) {
      return `ℹ️ Belum ada daemon Stateful LSP aktif pada sesi ini (lazy-spawn saat dipanggil).\n• Bahasa terkonfigurasi: ${configured}`;
    }
    const rows = active.map(
      (a) =>
        `  • [${a.language}${a.inSandbox ? " · sandbox" : " · host"}] pid=${a.pid} | root=\`${a.root}\` | docs=${a.openDocs} | idle=${a.idleSec}s | cmd=\`${a.command}\``
    );
    return `🧠 **Stateful LSP Aktif (${active.length} daemon):**\n${rows.join("\n")}\n\n• Bahasa terkonfigurasi: ${configured}`;
  }

  const rawTarget = args.path || args.filePath || args.file_path || "/workspace/work";
  const targetGuard = resolveFilePath(rawTarget, sessionId);
  if (!targetGuard.ok) return `⛔ ${targetGuard.error}`;
  const targetPath = targetGuard.path;

  if (!fs.existsSync(targetPath)) {
    return `❌ Path tidak ditemukan: ${toSandboxPath(targetPath, sessionId)}`;
  }

  const targetStat = await fsp.stat(targetPath);
  const targetIsFile = targetStat.isFile();
  const forceHost = Boolean(args._forceHostExec);

  // --- 1) HOVER (Type-aware Hover via Stateful LSP, fallback ke definition/symbols) ---
  if (action === "hover") {
    if (targetIsFile && !isSensitiveFile(targetPath)) {
      const pos = resolveCursorPosition(targetPath, args);
      if (pos) {
        const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
        if (client) {
          try {
            const hoverRes = await client.hover(targetPath, pos.line, pos.character);
            if (hoverRes && hoverRes.contents) {
              const shown = toSandboxPath(targetPath, sessionId);
              return truncate(
                `💡 **Hover ${formatLspBadge(client)} \`${shown}:${pos.line}:${pos.character}\`:**\n\n${hoverRes.contents}`,
                6000
              );
            }
          } catch (_) {}
        }
      }
    }
    action = args.symbol || args.query || args.line ? "definition" : "symbols";
  }

  // --- 2) CALL HIERARCHY (incoming_calls / outgoing_calls via Stateful LSP, fallback ke references) ---
  if (action === "incoming_calls" || action === "outgoing_calls") {
    if (targetIsFile && !isSensitiveFile(targetPath)) {
      const pos = resolveCursorPosition(targetPath, args);
      if (pos) {
        const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
        if (client) {
          try {
            const dir = action === "outgoing_calls" ? "outgoing" : "incoming";
            const ch = await client.callHierarchy(targetPath, pos.line, pos.character, dir);
            if (ch && ch.target) {
              const title = dir === "outgoing" ? "Outgoing Calls (Dipanggil Oleh)" : "Incoming Calls (Pemanggil)";
              const header = `📞 **${title} ${formatLspBadge(client)} \`${ch.target.name}\` (${ch.target.sandboxPath}:${ch.target.line1}):**`;
              if (ch.calls.length === 0) {
                return `${header}\n\nℹ️ Tidak ditemukan ${dir} calls.`;
              }
              const rows = ch.calls.slice(0, 40).map((c) => {
                const detail = c.detail ? ` (${c.detail})` : "";
                return `  • \`${c.name}\`${detail} — ${c.sandboxPath}:${c.line1}:${c.col1}`;
              });
              return truncate(`${header}\n\n${rows.join("\n")}`, 8000);
            }
          } catch (_) {}
        }
      }
    }
    action = "references";
  }

  // --- 3) SYMBOLS (Outline 1 file, Workspace Symbol Search, atau Repo Symbol Map) ---
  if (action === "symbols" || action === "outline") {
    if (targetIsFile) {
      if (isSensitiveFile(targetPath)) return "⛔ File sensitif tidak dapat diinspeksi.";
      const shown = toSandboxPath(targetPath, sessionId);
      const ext = path.extname(targetPath).toLowerCase();

      // Untuk bahasa di luar TS/JS/Python (mis. Go/Rust/custom), utamakan Stateful LSP documentSymbol
      if (!JS_TS_EXTS.has(ext) && ext !== ".py") {
        const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
        if (client) {
          try {
            const rawSyms = await client.documentSymbols(targetPath);
            const flat = flattenLspDocumentSymbols(rawSyms);
            if (flat.length > 0) {
              const lines = flat.slice(0, 120).map((s) => {
                const indent = s.parent ? "    " : "  ";
                const range = s.startLine === s.endLine ? `L${s.startLine}` : `L${s.startLine}-${s.endLine}`;
                return `${indent}• [${s.kind}] \`${s.signature}\` — ${range}`;
              });
              return truncate(
                `🧭 **Outline Simbol ${formatLspBadge(client)} \`${shown}\` (${flat.length} simbol):**\n\n${lines.join("\n")}`,
                8000
              );
            }
          } catch (_) {}
        }
      }

      const { symbols, syntaxError } = await extractFileSymbols(targetPath);
      if (syntaxError) {
        return `⚠️ Gagal mem-parsing AST \`${shown}\`: ${syntaxError}`;
      }
      if (symbols.length === 0) {
        return `ℹ️ Tidak ditemukan simbol tingkat atas (class/function/type/const) di \`${shown}\`.`;
      }
      const lines = symbols.map((s) => {
        const indent = s.parent ? "    " : "  ";
        const expBadge = s.exported ? " [export]" : "";
        const range = s.startLine === s.endLine ? `L${s.startLine}` : `L${s.startLine}-${s.endLine}`;
        return `${indent}• [${s.kind}] \`${s.signature}\`${expBadge} — ${range}`;
      });
      return truncate(`🧭 **Outline Simbol \`${shown}\` (${symbols.length} simbol):**\n\n${lines.join("\n")}`, 8000);
    }

    // Mode Workspace Symbol Search via Stateful LSP bila query/symbol diberikan pada folder
    const wsQuery = String(args.query || args.symbol || "").trim();
    if (wsQuery || rawAction === "workspacesymbol" || rawAction === "workspace_symbol") {
      const sampleFiles = await collectCodeFiles(targetPath, 10);
      for (const sample of sampleFiles) {
        const client = await getLspClientForFile(sessionId, sample, { forceHost }).catch(() => null);
        if (!client) continue;
        try {
          const wsSyms = await client.workspaceSymbols(wsQuery);
          if (wsSyms.length > 0) {
            const rows = wsSyms.slice(0, 50).map((s) => {
              const kind = LSP_SYMBOL_KIND_NAMES[s.kind] || "symbol";
              const ctx = s.containerName ? ` (${s.containerName})` : "";
              return `  • [${kind}] \`${s.name}\`${ctx} — ${s.sandboxPath}:${s.line1}:${s.col1}`;
            });
            return truncate(
              `🔎 **Workspace Symbols ${formatLspBadge(client)} \`${wsQuery || "*"}\` (${wsSyms.length} ditemukan):**\n\n${rows.join("\n")}`,
              8000
            );
          }
        } catch (_) {}
        break;
      }
    }

    // Mode Peta Simbol Direktori (Repo Map)
    const maxFiles = Math.min(Math.max(Number(args.max_files) || 25, 1), 60);
    const codeFiles = await collectCodeFiles(targetPath, maxFiles);
    if (codeFiles.length === 0) {
      return `ℹ️ Tidak ditemukan file kode sumber di \`${toSandboxPath(targetPath, sessionId)}\`.`;
    }
    const blocks = [];
    let totalSyms = 0;
    for (const fp of codeFiles) {
      const { symbols } = await extractFileSymbols(fp);
      const topSyms = symbols.filter((s) => !s.parent);
      if (topSyms.length === 0) continue;
      totalSyms += topSyms.length;
      const summary = topSyms
        .slice(0, 14)
        .map((s) => `${s.kind} \`${s.name}\` (L${s.startLine})`)
        .join(", ");
      const more = topSyms.length > 14 ? `, +${topSyms.length - 14} lainnya` : "";
      blocks.push(`📄 **${toSandboxPath(fp, sessionId)}**\n  ${summary}${more}`);
    }
    if (blocks.length === 0) {
      return `ℹ️ ${codeFiles.length} file diperiksa di \`${toSandboxPath(targetPath, sessionId)}\`, namun belum ada deklarasi simbol utama.`;
    }
    return truncate(
      `🗺️ **Peta Simbol Repositori \`${toSandboxPath(targetPath, sessionId)}\` (${blocks.length} file, ${totalSyms} simbol utama):**\n\n` +
        blocks.join("\n\n"),
      8000
    );
  }

  // --- 4) DEFINITION / IMPLEMENTATION (Stateful LSP type-aware dahulu, fallback ke AST) ---
  if (action === "definition" || action === "def" || action === "implementation") {
    const isImpl = action === "implementation";
    if (targetIsFile && !isSensitiveFile(targetPath)) {
      const pos = resolveCursorPosition(targetPath, args);
      if (pos) {
        const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
        if (client) {
          try {
            const locs = await client.definition(targetPath, pos.line, pos.character, { implementation: isImpl });
            if (locs.length > 0) {
              const symLabel = String(
                args.symbol || args.query || extractSymbolAtPosition(targetPath, pos.line, pos.character) || ""
              ).trim();
              const formatted = locs.slice(0, 10).map((loc) => {
                const snippet = formatCodeSnippet(loc.hostPath, loc.line1, 1, 5);
                return `📌 **${loc.sandboxPath}:${loc.line1}:${loc.col1}**${snippet ? `\n${snippet}` : ""}`;
              });
              const title = isImpl ? "Implementasi" : "Definisi";
              return truncate(
                `🎯 **${title} ${formatLspBadge(client)}${symLabel ? ` \`${symLabel}\`` : ""} (${locs.length} lokasi ditemukan):**\n\n${formatted.join("\n\n")}`,
                8000
              );
            }
          } catch (_) {}
        }
      }
    }

    const symbol = String(
      args.symbol || args.query || extractSymbolAtPosition(targetPath, args.line, args.character) || ""
    ).trim();
    if (!symbol) {
      return "❌ Parameter 'symbol' (atau koordinat 'line' & 'character' pada file) wajib diisi untuk action='definition'.";
    }

    const searchRoot = inferProjectSearchRoot(targetPath, wsRoot);
    const hits = await findSymbolOccurrences(searchRoot, symbol, 100);
    const uniqueFiles = [...new Set(hits.map((h) => h.fullPath))].slice(0, 40);
    const defs = [];

    for (const fp of uniqueFiles) {
      try {
        const { symbols } = await extractFileSymbols(fp);
        const matched = symbols.filter((s) => s.name === symbol);
        if (matched.length === 0) continue;
        const lines = (await fsp.readFile(fp, "utf-8")).split(/\r?\n/);
        for (const sym of matched) {
          const sIdx = Math.max(0, sym.startLine - 2);
          const eIdx = Math.min(lines.length - 1, Math.min(sym.endLine - 1, sym.startLine + 6));
          const snippet = [];
          for (let k = sIdx; k <= eIdx; k++) {
            const mark = k + 1 === sym.startLine ? ">" : " ";
            snippet.push(`  ${mark} ${String(k + 1).padStart(4, " ")} | ${lines[k].slice(0, 150)}`);
          }
          defs.push({
            displayPath: toSandboxPath(fp, sessionId),
            sym,
            snippet: snippet.join("\n")
          });
        }
      } catch (_) {}
    }

    if (defs.length === 0) {
      return `🔍 Deklarasi AST untuk simbol \`${symbol}\` tidak ditemukan di \`${toSandboxPath(targetPath, sessionId)}\`. Coba action='references' atau tool \`code_search\`.`;
    }

    const formatted = defs
      .slice(0, 10)
      .map(
        (d) =>
          `📌 **${d.displayPath}:${d.sym.startLine}** — [${d.sym.kind}] \`${d.sym.signature}\`${
            d.sym.exported ? " [export]" : ""
          }\n${d.snippet}`
      )
      .join("\n\n");

    return truncate(`🎯 **Definisi Simbol \`${symbol}\` (${defs.length} lokasi ditemukan):**\n\n${formatted}`, 8000);
  }

  // --- 5) REFERENCES (Stateful LSP type-aware dahulu, fallback ke ripgrep+AST) ---
  if (action === "references" || action === "refs") {
    const maxRes = Math.min(Math.max(Number(args.max_results) || 40, 1), 100);
    if (targetIsFile && !isSensitiveFile(targetPath)) {
      const pos = resolveCursorPosition(targetPath, args);
      if (pos) {
        const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
        if (client) {
          try {
            const locs = await client.references(targetPath, pos.line, pos.character, { includeDeclaration: true });
            if (locs.length > 0) {
              const symLabel = String(
                args.symbol || args.query || extractSymbolAtPosition(targetPath, pos.line, pos.character) || ""
              ).trim();
              const defLocs = await client.definition(targetPath, pos.line, pos.character).catch(() => []);
              const defKeys = new Set(defLocs.map((d) => `${d.sandboxPath}:${d.line1}`));
              const importExportRe = /\b(import|export|require|module\.exports|from)\b/;
              const groups = { def: [], imp: [], use: [] };
              const fileLinesCache = new Map();
              const seenFiles = new Set();

              for (const loc of locs.slice(0, maxRes)) {
                seenFiles.add(loc.sandboxPath);
                let lineText = "";
                if (loc.hostPath && !isSensitiveFile(loc.hostPath) && fs.existsSync(loc.hostPath)) {
                  if (!fileLinesCache.has(loc.hostPath)) {
                    try {
                      fileLinesCache.set(loc.hostPath, fs.readFileSync(loc.hostPath, "utf-8").split(/\r?\n/));
                    } catch (_) {
                      fileLinesCache.set(loc.hostPath, []);
                    }
                  }
                  const arr = fileLinesCache.get(loc.hostPath);
                  lineText = String(arr[loc.line1 - 1] || "").trim().slice(0, 160);
                }
                const entry = `  • ${loc.sandboxPath}:${loc.line1}:${loc.col1}${lineText ? `: ${lineText}` : ""}`;
                if (defKeys.has(`${loc.sandboxPath}:${loc.line1}`)) {
                  groups.def.push(entry);
                } else if (importExportRe.test(lineText)) {
                  groups.imp.push(entry);
                } else {
                  groups.use.push(entry);
                }
              }

              const sections = [];
              if (groups.def.length) sections.push(`📌 **[DEFINITION (${groups.def.length})]**\n${groups.def.join("\n")}`);
              if (groups.imp.length) sections.push(`📦 **[IMPORT / EXPORT (${groups.imp.length})]**\n${groups.imp.join("\n")}`);
              if (groups.use.length) sections.push(`🔗 **[CALL / USAGE (${groups.use.length})]**\n${groups.use.join("\n")}`);

              return truncate(
                `🔎 **Referensi ${formatLspBadge(client)}${symLabel ? ` \`${symLabel}\`` : ""} (${locs.length} kemunculan di ${seenFiles.size} file):**\n\n` +
                  sections.join("\n\n"),
                8000
              );
            }
          } catch (_) {}
        }
      }
    }

    const symbol = String(
      args.symbol || args.query || extractSymbolAtPosition(targetPath, args.line, args.character) || ""
    ).trim();
    if (!symbol) {
      return "❌ Parameter 'symbol' (atau koordinat 'line' & 'character' pada file) wajib diisi untuk action='references'.";
    }

    const searchRoot = inferProjectSearchRoot(targetPath, wsRoot);
    const hits = await findSymbolOccurrences(searchRoot, symbol, maxRes);
    if (hits.length === 0) {
      return `🔍 Tidak ditemukan referensi kata-utuh untuk simbol \`${symbol}\` di \`${toSandboxPath(targetPath, sessionId)}\`.`;
    }

    // Petakan baris definisi per file agar referensi bisa diklasifikasikan akurat
    const defLinesByFile = new Map();
    const candidateFiles = [...new Set(hits.map((h) => h.fullPath))].slice(0, 35);
    for (const fp of candidateFiles) {
      try {
        const { symbols } = await extractFileSymbols(fp);
        const set = new Set(symbols.filter((s) => s.name === symbol).map((s) => s.startLine));
        defLinesByFile.set(fp, set);
      } catch (_) {}
    }

    const importExportRe = /\b(import|export|require|module\.exports|from)\b/;
    const groups = { def: [], imp: [], use: [] };

    for (const h of hits) {
      const disp = toSandboxPath(h.fullPath, sessionId);
      const entry = `  • ${disp}:${h.lineNumber}: ${h.lineText.trim().slice(0, 160)}`;
      if (defLinesByFile.get(h.fullPath)?.has(h.lineNumber)) {
        groups.def.push(entry);
      } else if (importExportRe.test(h.lineText)) {
        groups.imp.push(entry);
      } else {
        groups.use.push(entry);
      }
    }

    const sections = [];
    if (groups.def.length) sections.push(`📌 **[DEFINITION (${groups.def.length})]**\n${groups.def.join("\n")}`);
    if (groups.imp.length) sections.push(`📦 **[IMPORT / EXPORT (${groups.imp.length})]**\n${groups.imp.join("\n")}`);
    if (groups.use.length) sections.push(`🔗 **[CALL / USAGE (${groups.use.length})]**\n${groups.use.join("\n")}`);

    return truncate(
      `🔎 **Referensi Simbol \`${symbol}\` (${hits.length} kemunculan di ${candidateFiles.length} file):**\n\n` +
        sections.join("\n\n"),
      8000
    );
  }

  // --- 6) DIAGNOSTICS (Stateful LSP untuk 1 file; Project-Wide TS + Python Pyright/AST untuk folder) ---
  if (action === "diagnostics" || action === "typecheck" || action === "check") {
    const checkJs = Boolean(args.check_js);
    const reports = [];
    const useSandbox = !forceHost && isSandboxRunning(sessionId);
    const containerName = useSandbox ? getSafeContainerName(sessionId) : null;
    const sandboxTargetPath = toSandboxPath(targetPath, sessionId);

    // Jika target adalah 1 file spesifik, gunakan Stateful LSP langsung (TS 7, Pyright, Gopls, Rust-analyzer, dll.)
    if (targetIsFile && !isSensitiveFile(targetPath)) {
      const client = await getLspClientForFile(sessionId, targetPath, { forceHost }).catch(() => null);
      if (client) {
        try {
          const lspDiags = await client.diagnostics(targetPath);
          const badge = formatLspBadge(client);
          const errorsAndWarns = lspDiags.filter((d) => d.severity <= 2);
          const label =
            client.langCfg.id === "typescript"
              ? "TypeScript / JS Diagnostics"
              : client.langCfg.id === "python"
              ? "Python Typecheck"
              : `${client.langCfg.label} Diagnostics`;
          if (errorsAndWarns.length === 0) {
            return `✅ **${label} ${badge} (1 file: \`${sandboxTargetPath}\`):** Lulus bersih — 0 error tipe/kompilasi!`;
          }
          const errLines = errorsAndWarns.slice(0, 25).map((d) => {
            const sev = d.severity === 2 ? "warn" : "error";
            const codeTag = d.code ? (client.langCfg.id === "typescript" && /^\d+$/.test(d.code) ? `TS${d.code}` : d.code) : sev;
            return `  • [${d.sandboxPath}:${d.line1}:${d.col1}] ${codeTag}: ${d.message}`;
          });
          const more =
            errorsAndWarns.length > 25 ? `\n  ... (+${errorsAndWarns.length - 25} diagnostik lainnya)` : "";
          return truncate(
            `⚠️ **${label} ${badge} (${errorsAndWarns.length} temuan pada \`${sandboxTargetPath}\`):**\n` +
              errLines.join("\n") +
              more,
            8000
          );
        } catch (_) {}
      }
    }

    const tryParseLastJson = (raw) => {
      const text = String(raw || "").trim();
      if (!text) return null;
      try {
        return JSON.parse(text.split("\n").pop());
      } catch (_) {
        return null;
      }
    };

    // a) TypeScript / JavaScript Program Diagnostics
    let tsParsed = null;
    let tsFromSandbox = false;
    if (useSandbox && containerName) {
      const sbTsRes = await execFileAsync(
        "docker",
        [
          "exec",
          "-i",
          "-w",
          "/workspace",
          "-e",
          "NODE_PATH=/opt/shared/npm/lib/node_modules:/usr/local/lib/node_modules:/usr/lib/node_modules",
          containerName,
          "node",
          "-e",
          TS_PROGRAM_DIAG_RUNNER,
          "",
          sandboxTargetPath,
          checkJs ? "1" : "0",
          "/workspace"
        ],
        { timeout: 25_000 }
      );
      tsParsed = tryParseLastJson(sbTsRes.stdout);
      if (tsParsed) tsFromSandbox = true;
    }
    if (!tsParsed) {
      const tsPath = resolveTsModulePath();
      if (tsPath) {
        const tsRes = await execFileAsync(
          process.execPath,
          ["-e", TS_PROGRAM_DIAG_RUNNER, tsPath, targetPath, checkJs ? "1" : "0", wsRoot || targetPath],
          { timeout: 25_000 }
        );
        tsParsed = tryParseLastJson(tsRes.stdout);
      }
    }
    if (tsParsed && tsParsed.filesChecked > 0) {
      const tsBadge = tsFromSandbox ? " [sandbox]" : "";
      const cfgLabel = tsParsed.configFile ? toSandboxPath(tsParsed.configFile, sessionId) : "auto-compiler-options";
      const diags = Array.isArray(tsParsed.diagnostics) ? tsParsed.diagnostics : [];
      if (diags.length === 0) {
        reports.push(
          `✅ **TypeScript / JS Diagnostics${tsBadge} (${tsParsed.filesChecked} file, config: \`${cfgLabel}\`):** Lulus bersih — 0 error tipe/kompilasi!`
        );
      } else {
        const errLines = diags.slice(0, 25).map((d) => {
          const loc = d.file ? `${toSandboxPath(d.file, sessionId)}:${d.line || 1}:${d.col || 1}` : "global";
          return `  • [${loc}] TS${d.code}: ${d.message}`;
        });
        const totalErrs = Number(tsParsed.totalErrors) || diags.length;
        const more =
          totalErrs > 25 ? `\n  ... (+${totalErrs - 25} diagnostik lainnya)` : "";
        reports.push(
          `⚠️ **TypeScript / JS Diagnostics${tsBadge} (${totalErrs} temuan pada ${tsParsed.filesChecked} file, config: \`${cfgLabel}\`):**\n` +
            errLines.join("\n") +
            more
        );
      }
    }

    // b) Python Project Diagnostics (AST + Relative Import Verifier + Pyright Typecheck di sandbox)
    let pyParsed = null;
    let pyFromSandbox = false;
    if (useSandbox && containerName) {
      const sbPyRes = await execFileAsync(
        "docker",
        [
          "exec",
          "-i",
          "-w",
          "/workspace",
          "-e",
          "PYTHONPATH=/opt/shared/pyuser/lib/python3.12/site-packages",
          containerName,
          "python3",
          "-c",
          PYTHON_PROJECT_DIAG_SCRIPT,
          sandboxTargetPath
        ],
        { timeout: 15_000 }
      );
      pyParsed = tryParseLastJson(sbPyRes.stdout);
      if (pyParsed) pyFromSandbox = true;
    }
    if (!pyParsed) {
      const pyRes = await execFileAsync("python3", ["-c", PYTHON_PROJECT_DIAG_SCRIPT, targetPath], { timeout: 15_000 });
      pyParsed = tryParseLastJson(pyRes.stdout);
    }
    if (pyParsed && pyParsed.filesChecked > 0) {
      const pyBadge = pyFromSandbox ? " [sandbox]" : "";
      const issues = Array.isArray(pyParsed.issues) ? pyParsed.issues : [];
      if (issues.length === 0) {
        reports.push(`✅ **Python AST & Import Check${pyBadge} (${pyParsed.filesChecked} file):** Lulus bersih — 0 masalah!`);
      } else {
        const pyLines = issues.map(
          (iss) => `  • [${toSandboxPath(iss.file, sessionId)}:${iss.line}] ${iss.code}: ${iss.message}`
        );
        reports.push(
          `⚠️ **Python AST & Import Check${pyBadge} (${issues.length} temuan pada ${pyParsed.filesChecked} file):**\n` +
            pyLines.join("\n")
        );
      }

      // Pyright full project-wide typecheck di dalam sandbox bila tersedia
      if (useSandbox && containerName) {
        const pyrightRes = await execFileAsync(
          "docker",
          [
            "exec",
            "-i",
            "-w",
            sandboxTargetPath,
            "-e",
            "PYTHONPATH=/opt/shared/pyuser/lib/python3.12/site-packages",
            containerName,
            "bash",
            "-c",
            `if [ -x /opt/shared/npm/bin/pyright ]; then /opt/shared/npm/bin/pyright --outputjson "$1"; elif command -v pyright >/dev/null 2>&1; then pyright --outputjson "$1"; fi`,
            "_",
            sandboxTargetPath
          ],
          { timeout: 25_000 }
        );
        const rawPr = String(pyrightRes.stdout || "").trim();
        if (rawPr.startsWith("{")) {
          try {
            const prJson = JSON.parse(rawPr);
            const prDiags = (Array.isArray(prJson.generalDiagnostics) ? prJson.generalDiagnostics : []).filter(
              (d) => d.severity === "error" || d.severity === "warning"
            );
            const analyzed = Number(prJson.summary?.filesAnalyzed) || pyParsed.filesChecked;
            if (prDiags.length === 0) {
              reports.push(`✅ **Python Typecheck (Pyright) [sandbox] (${analyzed} file):** Lulus bersih — 0 error tipe!`);
            } else {
              const prLines = prDiags.slice(0, 25).map((d) => {
                const line1 = Number(d.range?.start?.line ?? 0) + 1;
                const col1 = Number(d.range?.start?.character ?? 0) + 1;
                const msg = String(d.message || "").replace(/\s+/g, " ").trim();
                return `  • [${toSandboxPath(d.file || sandboxTargetPath, sessionId)}:${line1}:${col1}] ${d.rule || d.severity}: ${msg}`;
              });
              const more = prDiags.length > 25 ? `\n  ... (+${prDiags.length - 25} diagnostik lainnya)` : "";
              reports.push(
                `⚠️ **Python Typecheck (Pyright) [sandbox] (${prDiags.length} temuan pada ${analyzed} file):**\n` +
                  prLines.join("\n") +
                  more
              );
            }
          } catch (_) {}
        }
      }
    }

    if (reports.length === 0) {
      return `ℹ️ Tidak ditemukan file TypeScript/JavaScript atau Python untuk diperiksa di \`${toSandboxPath(targetPath, sessionId)}\`.`;
    }
    return truncate(reports.join("\n\n"), 8000);
  }

  return `❌ Action '${action}' tidak dikenal pada code_intel. Gunakan: 'symbols', 'hover', 'definition', 'implementation', 'references', 'incoming_calls', 'outgoing_calls', 'diagnostics', atau 'status'.`;
}

module.exports = {
  toolCodeIntel,
  extractTsJsSymbols,
  extractPythonSymbols,
  extractFileSymbols
};
