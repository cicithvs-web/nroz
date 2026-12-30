/**
 * lib/shellSelfKillGuard.js — Detektor deterministik pola `pkill -f` / `pkill --full`
 * yang akan mencocokkan cmdline shell-nya sendiri (di inline SSH, `bash -c` / `sh -c`,
 * `su -c`, `docker exec ... sh -c`, maupun wrapper job sandbox `/workspace/.bg/bg*.sh`).
 *
 * Cara kerja:
 *   1. Membuang isi heredoc & komentar agar penulisan file script (`cat << 'EOF' > ...`)
 *      atau `grep`/`echo` tidak memicu false positive.
 *   2. Memecah pipeline shell secara sadar-kutipan dan mengupas wrapper (`sshpass`, `timeout`,
 *      `sudo`, `env`, `nohup`, `nice`, `ssh`, `bash -c`, `su -c`, `docker exec ... bash -c`, `eval`).
 *   3. Menguji pola regex `pkill -f` langsung terhadap simulasi `/proc/<pid>/cmdline` shell induk.
 *   4. Bila cocok (pasti self-kill), menyusun & memverifikasi secara matematis alternatif pola
 *      bracket (mis. `[u]serbot-m/start.js`), atau memperingatkan bila pola juga muncul di bagian
 *      lain perintah yang sama sehingga butuh anchor `^...` / PID / file script.
 */

const path = require("path");

const SANDBOX_WRAPPER_CMDLINES = [
  "bash -c echo 12345 > /workspace/.bg/bg1.pid; bash /workspace/.bg/bg1.sh > /workspace/.bg/bg1.out 2> /workspace/.bg/bg1.err; rc=$?; printf '%s\\n' \"$rc\" > /workspace/.bg/bg1.exit.tmp && mv -f /workspace/.bg/bg1.exit.tmp /workspace/.bg/bg1.exit",
  "bash /workspace/.bg/bg1.sh"
];

const SSH_FLAGS_WITH_ARG = new Set([
  "B", "b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "p", "Q", "R", "S", "W", "w"
]);

const PKILL_SHORT_FLAGS_WITH_ARG = new Set(["d", "F", "g", "G", "P", "s", "t", "u", "U", "O"]);
const PKILL_LONG_FLAGS_WITH_ARG = new Set([
  "--signal", "--delimiter", "--pidfile", "--pgroup", "--group", "--parent",
  "--session", "--terminal", "--euid", "--uid", "--older", "--ns", "--nslist", "--runstates"
]);

const INLINE_SHELL_BINS = new Set(["bash", "sh", "dash", "zsh", "ash", "ksh"]);

function stripHeredocBodies(script) {
  const lines = String(script || "").split(/\r?\n/);
  const out = [];
  const pendingDelims = [];

  for (const line of lines) {
    if (pendingDelims.length > 0) {
      const current = pendingDelims[0];
      const checkLine = current.stripTabs ? line.replace(/^\t+/, "") : line;
      if (checkLine === current.delim) {
        pendingDelims.shift();
      }
      continue;
    }

    out.push(line);

    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === "#") break;
      if (!inSingle && !inDouble && ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const rest = line.slice(i + 2);
        const m = rest.match(/^(-)?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_.-]*))/);
        if (m) {
          const delim = m[2] || m[3] || m[4];
          if (delim) {
            pendingDelims.push({ delim, stripTabs: Boolean(m[1]) });
          }
          i += 1 + m[0].length;
        }
      }
    }
  }

  return out.join("\n");
}

function splitShellSegments(command) {
  const text = stripHeredocBodies(command);
  const segments = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let cmdSubDepth = 0;

  const pushBuf = () => {
    const trimmed = buf.trim();
    if (trimmed) segments.push(trimmed);
    buf = "";
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    const prev = i > 0 ? text[i - 1] : "";

    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "(" && prev === "$") {
        cmdSubDepth++;
        buf += ch;
        continue;
      }
      if (ch === ")" && cmdSubDepth > 0) {
        cmdSubDepth--;
        buf += ch;
        continue;
      }
      if (cmdSubDepth > 0) {
        buf += ch;
        continue;
      }
      if (ch === "#" && (!buf.trim() || /\s/.test(prev))) {
        while (i < text.length && text[i] !== "\n") i++;
        pushBuf();
        continue;
      }
      if (ch === "\n" || ch === ";") {
        pushBuf();
        continue;
      }
      if (ch === "|" && (next === "|" || next === "&")) {
        pushBuf();
        i++;
        continue;
      }
      if (ch === "|") {
        pushBuf();
        continue;
      }
      if (ch === "&" && next === "&") {
        pushBuf();
        i++;
        continue;
      }
      // Jangan pecah pengalihan `2>&1` atau `&>/dev/null`
      if (ch === "&" && prev !== ">" && next !== ">") {
        pushBuf();
        continue;
      }
      if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
        if (ch === "{" && prev === "$") {
          buf += ch;
          continue;
        }
        if (ch === "}" && /\$\{[^}]*$/.test(buf)) {
          buf += ch;
          continue;
        }
        pushBuf();
        continue;
      }
    }

    buf += ch;
  }
  pushBuf();
  return segments;
}

function extractCommandSubstitutions(segment) {
  const results = [];
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === "$" && segment[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      let subEsc = false;
      for (; j < segment.length && depth > 0; j++) {
        const c = segment[j];
        if (subEsc) {
          subEsc = false;
          continue;
        }
        if (c === "\\" && !subSingle) {
          subEsc = true;
          continue;
        }
        if (c === "'" && !subDouble) {
          subSingle = !subSingle;
          continue;
        }
        if (c === '"' && !subSingle) {
          subDouble = !subDouble;
          continue;
        }
        if (!subSingle && !subDouble) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        }
      }
      if (depth === 0) {
        const body = segment.slice(i + 2, j - 1).trim();
        if (body) results.push(body);
        i = j - 1;
      }
    }
  }
  return results;
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      cur += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      if (inDouble) {
        const next = segment[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          escaped = true;
        } else {
          cur += ch;
          hasToken = true;
        }
      } else {
        escaped = true;
      }
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);

  // Bersihkan token pengalihan I/O (`2>&1`, `>/dev/null`, `> out.log`)
  const cleaned = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^(?:\d*>>?|\d*<&|\d*>&\d*|\d*<|&>>?)$/.test(tok)) {
      if (!/[&]\d+$/.test(tok)) i++;
      continue;
    }
    if (/^(?:\d*>>?|\d*<|&>>?)\S+/.test(tok)) {
      continue;
    }
    cleaned.push(tok);
  }
  return cleaned;
}

function unwrapCommandPrefixes(tokens) {
  let i = 0;
  const keywords = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time", "command", "builtin", "exec", "nohup"]);
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) {
      i++;
      continue;
    }
    if (keywords.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    const base = path.posix.basename(tok);
    if (base === "env") {
      i++;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "-u" || t === "-C" || t === "--unset" || t === "--chdir") {
          i += 2;
        } else if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === "sudo") {
      i++;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t === "--") {
          i++;
          break;
        }
        if (/^-[ugChprtU]$/.test(t)) {
          i += 2;
        } else if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === "nice") {
      i++;
      if (tokens[i] === "-n") i += 2;
      else if (/^-\d+$/.test(tokens[i] || "")) i++;
      continue;
    }
    if (base === "ionice") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "-c" || tokens[i] === "-n") i += 2;
        else i++;
      }
      continue;
    }
    if (base === "stdbuf") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (/^-[ioe]$/.test(tokens[i])) i += 2;
        else i++;
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "-s" || tokens[i] === "-k" || tokens[i] === "--signal" || tokens[i] === "--kill-after") {
          i += 2;
        } else {
          i++;
        }
      }
      if (i < tokens.length) i++;
      continue;
    }
    if (base === "sshpass") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "-p" || tokens[i] === "-f" || tokens[i] === "-d" || tokens[i] === "-P") {
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function collectInlineVarAssignments(script) {
  const vars = new Map();
  const re = /(?:^|[;\n&|]\s*)(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("([^"$`\\]*)"|'([^']*)'|([^\s;|&'"`$]+))/g;
  let m;
  while ((m = re.exec(String(script || ""))) !== null) {
    const val = m[3] ?? m[4] ?? m[5] ?? "";
    if (val) vars.set(m[1], val);
  }
  return vars;
}

function expandKnownVars(pattern, vars) {
  if (!vars || vars.size === 0 || !pattern.includes("$")) return pattern;
  return pattern.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, a, b) => {
    const key = a || b;
    return vars.has(key) ? vars.get(key) : full;
  });
}

function patternMatchesCmdline(pattern, cmdline, { hasIgnoreCase = false, hasExact = false } = {}) {
  const testPattern = hasExact ? `^(?:${pattern})$` : pattern;
  try {
    const re = new RegExp(testPattern, hasIgnoreCase ? "i" : "");
    return re.test(cmdline);
  } catch (_) {
    const a = hasIgnoreCase ? cmdline.toLowerCase() : cmdline;
    const b = hasIgnoreCase ? pattern.toLowerCase() : pattern;
    return hasExact ? a === b : a.includes(b);
  }
}

function bracketizeRegexBranch(branch) {
  let inClass = false;
  let escaped = false;
  for (let i = 0; i < branch.length; i++) {
    const ch = branch[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      continue;
    }
    if (!inClass && /[A-Za-z0-9]/.test(ch)) {
      return `${branch.slice(0, i)}[${ch}]${branch.slice(i + 1)}`;
    }
  }
  return null;
}

function splitTopLevelAlternation(pattern) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let inClass = false;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      cur += ch;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      cur += ch;
      continue;
    }
    if (!inClass) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "|" && depth === 0) {
        parts.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function suggestSafePkillPattern(pattern, cmdlines, { hasIgnoreCase = false, hasExact = false } = {}) {
  const branches = splitTopLevelAlternation(pattern);
  const transformed = branches.map(bracketizeRegexBranch);
  if (transformed.some((b) => !b)) return null;
  const candidate = transformed.join("|");
  if (candidate === pattern) return null;

  for (const line of cmdlines) {
    const simulated = line.split(pattern).join(candidate);
    if (patternMatchesCmdline(candidate, simulated, { hasIgnoreCase, hasExact })) {
      return null;
    }
  }
  return candidate;
}

function parsePkillArgs(tokens) {
  let hasFull = false;
  let hasIgnoreCase = false;
  let hasExact = false;
  let hasScopedFilter = false;
  let pattern = null;
  let endOfOpts = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (endOfOpts) {
      pattern = tok;
      break;
    }
    if (tok === "--") {
      endOfOpts = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      const optName = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
      if (optName === "--full") {
        hasFull = true;
        continue;
      }
      if (optName === "--ignore-case") {
        hasIgnoreCase = true;
        continue;
      }
      if (optName === "--exact") {
        hasExact = true;
        continue;
      }
      if (optName === "--parent" || optName === "--pidfile") {
        hasScopedFilter = true;
      }
      if (PKILL_LONG_FLAGS_WITH_ARG.has(optName) && eqIdx < 0) {
        i++;
      }
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      if (/^-\d+$/.test(tok) || /^-(?:SIG)?[A-Z][A-Z0-9+-]*$/.test(tok)) {
        continue;
      }
      const shortFlag = tok.slice(1);
      if (shortFlag.length === 1 && PKILL_SHORT_FLAGS_WITH_ARG.has(shortFlag)) {
        if (shortFlag === "P" || shortFlag === "F") hasScopedFilter = true;
        i++;
        continue;
      }
      // Flag pendek gabungan (mis. `-9f`, `-ef`, `-if`, `-xf`, `-fu root`, `-P123`)
      let consumesNext = false;
      for (let j = 0; j < shortFlag.length; j++) {
        const flagCh = shortFlag[j];
        if (flagCh === "P" || flagCh === "F") {
          hasScopedFilter = true;
          if (j === shortFlag.length - 1) consumesNext = true;
          break;
        }
        if (PKILL_SHORT_FLAGS_WITH_ARG.has(flagCh)) {
          if (j === shortFlag.length - 1) consumesNext = true;
          break;
        }
        if (flagCh === "f") hasFull = true;
        else if (flagCh === "i") hasIgnoreCase = true;
        else if (flagCh === "x") hasExact = true;
      }
      if (consumesNext) i++;
      continue;
    }
    pattern = tok;
    break;
  }

  return { hasFull, hasIgnoreCase, hasExact, hasScopedFilter, pattern };
}

function extractSshRemoteCommand(tokens) {
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "--") {
      i++;
      break;
    }
    if (!tok.startsWith("-") || tok === "-") break;
    const flagBody = tok.slice(1);
    if (flagBody.length === 1 && SSH_FLAGS_WITH_ARG.has(flagBody)) {
      i += 2;
      continue;
    }
    i++;
  }
  if (i >= tokens.length) return null;
  i++; // lewati target `[user@]host`
  if (i >= tokens.length) return null;
  return tokens.slice(i).join(" ").trim() || null;
}

function extractInlineShellCommand(tokens) {
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") break;
    if (tok === "-o" || tok === "+o") {
      i++;
      continue;
    }
    if (!tok.startsWith("-")) break;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
      return tokens[i + 1] || null;
    }
  }
  return null;
}

function unwrapDockerExecTokens(tokens) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (/^-[Hcl]$/.test(tokens[i]) || /^--(?:host|context|config|log-level)$/.test(tokens[i])) i += 2;
    else i++;
  }
  if (tokens[i] !== "exec") return null;
  i++;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    const tok = tokens[i];
    if (/^-[uew]$/.test(tok) || /^--(?:user|env|env-file|workdir|detach-keys)$/.test(tok)) {
      i += 2;
    } else {
      i++;
    }
  }
  if (i >= tokens.length) return null;
  i++; // lewati nama container
  return i < tokens.length ? tokens.slice(i) : null;
}

/**
 * Mendeteksi `pkill -f` / `pkill --full` yang akan mencocokkan cmdline shell-nya sendiri.
 * @returns {null | { pattern: string, suggestedPattern: string|null, contextLabel: string, reason: string, preview: string }}
 */
function detectPkillSelfMatch(command) {
  const raw = String(command || "");
  if (!/\bpkill\b/.test(raw)) return null;

  const inspect = (script, { cmdlines, contextLabel, isInline, depth }) => {
    if (depth > 5 || !script || !/\bpkill\b/.test(script)) return null;
    const inlineVars = isInline ? collectInlineVarAssignments(script) : null;
    const segments = splitShellSegments(script);

    for (const seg of segments) {
      if (!/\bpkill\b/.test(seg)) continue;

      // Periksa juga command substitution `$(pkill -f ...)` yang menempel di segmen ini
      for (const subBody of extractCommandSubstitutions(seg)) {
        if (/\bpkill\b/.test(subBody)) {
          const subHit = inspect(subBody, { cmdlines, contextLabel, isInline, depth: depth + 1 });
          if (subHit) return subHit;
        }
      }

      const rawTokens = tokenizeShellSegment(seg);
      if (rawTokens.length === 0) continue;
      const tokens = unwrapCommandPrefixes(rawTokens);
      if (tokens.length === 0) continue;

      const bin = path.posix.basename(tokens[0]);

      if (bin === "ssh") {
        const remoteCmd = extractSshRemoteCommand(tokens);
        if (remoteCmd) {
          const hit = inspect(remoteCmd, {
            cmdlines: [`bash -c ${remoteCmd}`, `sh -c ${remoteCmd}`],
            contextLabel: "perintah inline SSH",
            isInline: true,
            depth: depth + 1
          });
          if (hit) return hit;
        }
        continue;
      }

      if (INLINE_SHELL_BINS.has(bin)) {
        const inlineCmd = extractInlineShellCommand(tokens);
        if (inlineCmd) {
          const hit = inspect(inlineCmd, {
            cmdlines: [`${bin} -c ${inlineCmd}`, ...cmdlines],
            contextLabel: `subshell \`${bin} -c\``,
            isInline: true,
            depth: depth + 1
          });
          if (hit) return hit;
        }
        continue;
      }

      if (bin === "eval") {
        const evalBody = tokens.slice(1).join(" ").trim();
        if (evalBody) {
          const hit = inspect(evalBody, { cmdlines, contextLabel, isInline, depth: depth + 1 });
          if (hit) return hit;
        }
        continue;
      }

      if (bin === "su") {
        let suCmd = null;
        for (let i = 1; i < tokens.length; i++) {
          if (tokens[i] === "-c" || tokens[i] === "--command") {
            suCmd = tokens[i + 1] || null;
            break;
          }
          if (tokens[i].startsWith("--command=")) {
            suCmd = tokens[i].slice("--command=".length);
            break;
          }
        }
        if (suCmd) {
          const hit = inspect(suCmd, {
            cmdlines: [`bash -c ${suCmd}`, `sh -c ${suCmd}`, ...cmdlines],
            contextLabel: "subshell `su -c`",
            isInline: true,
            depth: depth + 1
          });
          if (hit) return hit;
        }
        continue;
      }

      if (bin === "docker" || bin === "podman") {
        const innerTokens = unwrapDockerExecTokens(tokens);
        if (innerTokens && innerTokens.length > 0) {
          const innerBin = path.posix.basename(innerTokens[0]);
          if (INLINE_SHELL_BINS.has(innerBin)) {
            const inlineCmd = extractInlineShellCommand(innerTokens);
            if (inlineCmd) {
              const hit = inspect(inlineCmd, {
                cmdlines: [`${innerBin} -c ${inlineCmd}`],
                contextLabel: `\`${bin} exec ${innerBin} -c\``,
                isInline: true,
                depth: depth + 1
              });
              if (hit) return hit;
            }
          }
        }
        continue;
      }

      if (bin === "pkill") {
        const parsed = parsePkillArgs(tokens);
        if (!parsed.hasFull || !parsed.pattern || parsed.hasScopedFilter) continue;

        const effectivePattern = expandKnownVars(parsed.pattern, inlineVars);
        const matchesSelf = cmdlines.some((line) =>
          patternMatchesCmdline(effectivePattern, line, {
            hasIgnoreCase: parsed.hasIgnoreCase,
            hasExact: parsed.hasExact
          })
        );
        if (!matchesSelf) continue;

        const suggestedPattern = isInline
          ? suggestSafePkillPattern(effectivePattern, cmdlines, {
              hasIgnoreCase: parsed.hasIgnoreCase,
              hasExact: parsed.hasExact
            })
          : null;

        let hint;
        if (!isInline) {
          hint =
            `Pola \`${parsed.pattern}\` cocok dengan proses wrapper sandbox (\`bash /workspace/.bg/bg*.sh\`) sehingga akan membunuh sesi \`bash\` ini sendiri dan memicu timeout/hang. ` +
            `Persempit pola ke proses target spesifik (mis. \`pkill -f "[n]ama_proses"\` atau \`pkill -x <nama>\`).`;
        } else if (suggestedPattern) {
          hint =
            `\`pkill -f "${parsed.pattern}"\` di dalam ${contextLabel} akan mencocokkan cmdline shell-nya sendiri sehingga membunuh sesi sebelum selesai. ` +
            `Gunakan pola bracket agar tidak mencocokkan diri sendiri, misal: \`pkill -f "${suggestedPattern}"\` (atau pakai PID langsung / \`pkill -x\` / jalankan via file script atau \`ssh ... bash -s << 'EOF'\`).`;
        } else {
          hint =
            `\`pkill -f "${parsed.pattern}"\` di dalam ${contextLabel} mencocokkan cmdline shell-nya sendiri (bahkan pola bracket tetap cocok dengan bagian lain perintah yang sama). ` +
            `Gunakan anchor spesifik (mis. \`^node ...\`), PID langsung (\`kill $(pm2 pid ...)\` / \`pkill -x\`), atau jalankan via file script / \`ssh ... bash -s << 'EOF'\`.`;
        }

        return {
          pattern: parsed.pattern,
          suggestedPattern,
          contextLabel,
          reason: hint,
          preview: seg.slice(0, 180)
        };
      }
    }

    return null;
  };

  return inspect(raw, {
    cmdlines: SANDBOX_WRAPPER_CMDLINES,
    contextLabel: "wrapper sandbox",
    isInline: false,
    depth: 0
  });
}

module.exports = {
  detectPkillSelfMatch,
  suggestSafePkillPattern,
  stripHeredocBodies,
  splitShellSegments,
  tokenizeShellSegment
};
