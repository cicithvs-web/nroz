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
const explicitTs = process.argv[1];
const targetPath = process.argv[2];
const checkJs = process.argv[3] === "1";
const isDir = fs.statSync(targetPath).isDirectory();
const baseDir = isDir ? targetPath : path.dirname(targetPath);
const stopDir = process.argv[4] || baseDir;

function loadTypeScript(startDir, limitDir, fallbackPath) {
  let cur = startDir;
  while (true) {
    const localCandidate = path.join(cur, "node_modules", "typescript");
    if (fs.existsSync(localCandidate)) {
      try { return require(localCandidate); } catch (_) {}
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
    try { return require(c); } catch (_) {}
  }
  return null;
}

const ts = loadTypeScript(baseDir, stopDir, explicitTs);
if (!ts) {
  process.exit(2);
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

const configFile = findConfig(baseDir, stopDir);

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
  if (isDir) {
    walk(targetPath);
    if (tsFiles.length > 0) {
      fileNames = checkJs ? [...tsFiles, ...jsFiles] : tsFiles;
    } else if (jsFiles.length > 0) {
      fileNames = jsFiles;
      options.checkJs = true;
    }
  } else {
    fileNames = [targetPath];
    if (/\\.(js|jsx|mjs|cjs)$/i.test(targetPath)) options.checkJs = true;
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
  if (
    raw === "definition" ||
    raw === "def" ||
    raw === "gotodefinition" ||
    raw === "go_to_definition" ||
    raw === "gotoimplementation" ||
    raw === "go_to_implementation"
  ) {
    return "definition";
  }
  if (
    raw === "references" ||
    raw === "refs" ||
    raw === "findreferences" ||
    raw === "find_references" ||
    raw === "incomingcalls" ||
    raw === "outgoingcalls"
  ) {
    return "references";
  }
  if (raw === "hover") {
    return args.symbol || args.query || args.line ? "definition" : "symbols";
  }
  if (raw === "diagnostics" || raw === "typecheck" || raw === "check") {
    return "diagnostics";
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
  const action = normalizeCodeIntelAction(args);
  const sessionId = String(args.sessionId || "default");
  const wsGuard = resolveFilePath("/workspace", sessionId);
  const wsRoot = wsGuard.ok ? wsGuard.path : null;

  const rawTarget = args.path || args.filePath || args.file_path || "/workspace/work";
  const targetGuard = resolveFilePath(rawTarget, sessionId);
  if (!targetGuard.ok) return `⛔ ${targetGuard.error}`;
  const targetPath = targetGuard.path;

  if (!fs.existsSync(targetPath)) {
    return `❌ Path tidak ditemukan: ${toSandboxPath(targetPath, sessionId)}`;
  }

  // --- 1) SYMBOLS (Outline 1 file atau Repo Symbol Map untuk folder) ---
  if (action === "symbols" || action === "outline") {
    const st = await fsp.stat(targetPath);
    if (st.isFile()) {
      if (isSensitiveFile(targetPath)) return "⛔ File sensitif tidak dapat diinspeksi.";
      const { symbols, syntaxError } = await extractFileSymbols(targetPath);
      const shown = toSandboxPath(targetPath, sessionId);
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

  // --- 2) DEFINITION (Go-to-Definition berbasis AST) ---
  if (action === "definition" || action === "def") {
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

  // --- 3) REFERENCES (Find All References terklasifikasi) ---
  if (action === "references" || action === "refs") {
    const symbol = String(
      args.symbol || args.query || extractSymbolAtPosition(targetPath, args.line, args.character) || ""
    ).trim();
    if (!symbol) {
      return "❌ Parameter 'symbol' (atau koordinat 'line' & 'character' pada file) wajib diisi untuk action='references'.";
    }
    const maxRes = Math.min(Math.max(Number(args.max_results) || 40, 1), 100);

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

  // --- 4) DIAGNOSTICS (Cross-File Typecheck TS/JS + Python AST/Import, Sandbox-Synced!) ---
  if (action === "diagnostics" || action === "typecheck" || action === "check") {
    const checkJs = Boolean(args.check_js);
    const reports = [];
    const useSandbox = !args._forceHostExec && isSandboxRunning(sessionId);
    const containerName = useSandbox ? getSafeContainerName(sessionId) : null;
    const sandboxTargetPath = toSandboxPath(targetPath, sessionId);
    const envBadge = useSandbox ? " [sandbox]" : "";

    // a) TypeScript / JavaScript Program Diagnostics
    let tsStdout = "";
    if (useSandbox && containerName) {
      const sbTsRes = await execFileAsync(
        "docker",
        [
          "exec",
          "-i",
          "-w",
          "/workspace",
          "-e",
          "NODE_PATH=/opt/shared/npm/lib/node_modules:/usr/local/lib/node_modules",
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
      if (sbTsRes.stdout.trim()) tsStdout = sbTsRes.stdout;
    }
    if (!tsStdout) {
      const tsPath = resolveTsModulePath();
      if (tsPath) {
        const tsRes = await execFileAsync(
          process.execPath,
          ["-e", TS_PROGRAM_DIAG_RUNNER, tsPath, targetPath, checkJs ? "1" : "0", wsRoot || targetPath],
          { timeout: 25_000 }
        );
        if (tsRes.stdout.trim()) tsStdout = tsRes.stdout;
      }
    }
    if (tsStdout.trim()) {
      try {
        const parsed = JSON.parse(tsStdout.trim().split("\n").pop());
        if (parsed.filesChecked > 0) {
          const cfgLabel = parsed.configFile ? toSandboxPath(parsed.configFile, sessionId) : "auto-compiler-options";
          if (parsed.diagnostics.length === 0) {
            reports.push(
              `✅ **TypeScript / JS Diagnostics${envBadge} (${parsed.filesChecked} file, config: \`${cfgLabel}\`):** Lulus bersih — 0 error tipe/kompilasi!`
            );
          } else {
            const errLines = parsed.diagnostics.slice(0, 25).map((d) => {
              const loc = d.file ? `${toSandboxPath(d.file, sessionId)}:${d.line || 1}:${d.col || 1}` : "global";
              return `  • [${loc}] TS${d.code}: ${d.message}`;
            });
            const more =
              parsed.totalErrors > 25 ? `\n  ... (+${parsed.totalErrors - 25} diagnostik lainnya)` : "";
            reports.push(
              `⚠️ **TypeScript / JS Diagnostics${envBadge} (${parsed.totalErrors} temuan pada ${parsed.filesChecked} file, config: \`${cfgLabel}\`):**\n` +
                errLines.join("\n") +
                more
            );
          }
        }
      } catch (_) {}
    }

    // b) Python Project Diagnostics (AST + Relative Import Verifier, Sandbox-Synced bila container hidup)
    let pyStdout = "";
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
      if (sbPyRes.stdout.trim()) pyStdout = sbPyRes.stdout;
    }
    if (!pyStdout) {
      const pyRes = await execFileAsync("python3", ["-c", PYTHON_PROJECT_DIAG_SCRIPT, targetPath], { timeout: 15_000 });
      if (pyRes.stdout.trim()) pyStdout = pyRes.stdout;
    }
    if (pyStdout.trim()) {
      try {
        const pyParsed = JSON.parse(pyStdout.trim().split("\n").pop());
        if (pyParsed.filesChecked > 0) {
          if (pyParsed.issues.length === 0) {
            reports.push(`✅ **Python AST & Import Check${envBadge} (${pyParsed.filesChecked} file):** Lulus bersih — 0 masalah!`);
          } else {
            const pyLines = pyParsed.issues.map(
              (iss) => `  • [${toSandboxPath(iss.file, sessionId)}:${iss.line}] ${iss.code}: ${iss.message}`
            );
            reports.push(
              `⚠️ **Python AST & Import Check${envBadge} (${pyParsed.issues.length} temuan pada ${pyParsed.filesChecked} file):**\n` +
                pyLines.join("\n")
            );
          }
        }
      } catch (_) {}
    }

    if (reports.length === 0) {
      return `ℹ️ Tidak ditemukan file TypeScript/JavaScript atau Python untuk diperiksa di \`${toSandboxPath(targetPath, sessionId)}\`.`;
    }
    return truncate(reports.join("\n\n"), 8000);
  }

  return `❌ Action '${action}' tidak dikenal pada code_intel. Gunakan: 'symbols', 'definition', 'references', atau 'diagnostics'.`;
}

module.exports = {
  toolCodeIntel,
  extractTsJsSymbols,
  extractPythonSymbols,
  extractFileSymbols
};
