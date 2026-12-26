/**
 * tools/describe.js — Ringkasan satu baris tiap tool call untuk draft progres di Telegram.
 */

const path = require("path");

/**
 * Ringkasan satu baris yang aman ditampilkan ke user: bukan dump argumen, tapi apa yang
 * sebenarnya sedang dikerjakan. Nilai yang terlihat seperti secret disamarkan.
 */
function describeToolCall(name, args = {}) {
  // Draft Telegram dikirim tanpa parse_mode, jadi karakter asli (underscore nama file,
  // tanda kutip, path) boleh dan justru harus ditampilkan apa adanya.
  const oneLine = (text, max = 90, fallback = "...") => {
    const bersih = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max).trim();
    return bersih || fallback;
  };

  const maskSecret = (text) =>
    oneLine(text, 4000)
      .replace(/(["']?(api[_-]?key|token|secret|password|authorization)["']?)\s*[:=]\s*["']?[^\s,"'}]+/gi, "$1:***");

  switch (name) {
    case "bash": {
      const cmd = oneLine(maskSecret(args.command), 75, "perintah");
      const desc = args.description ? `${oneLine(args.description, 45)} — ` : "";
      return `${desc}menjalankan \`${cmd}\`${args.run_in_background || args.background ? " (background)" : ""}`;
    }
    case "job_output":
      return args.wait
        ? `menunggu job ${oneLine(args.job_id, 20, "?")} selesai`
        : `membaca output baru job ${oneLine(args.job_id, 20, "?")}`;
    case "job_list":
      return "memeriksa daftar background job aktif";
    case "job_kill":
      return `menghentikan background job ${oneLine(args.job_id, 20, "?")}`;
    case "run_command": {
      const cmd = oneLine(maskSecret(args.command), 90, "perintah");
      return `menjalankan \`${cmd}\`${args.background ? " (latar belakang)" : ""}`;
    }
    case "check_command_output":
      return `mengecek output job ${oneLine(args.job_id, 20, "semua")}`;
    case "wait_command_output":
      return `menunggu job ${oneLine(args.job_id, 20, "?")} selesai`;
    case "process_session": {
      const act = oneLine(args.action || "poll", 12);
      if (act === "start") return `membuka terminal interaktif PTY: \`${oneLine(maskSecret(args.command), 65)}\``;
      if (act === "write" || act === "send_stdin") {
        return `mengirim input ke ${oneLine(args.pty_id, 10, "PTY")}: "${oneLine(maskSecret(args.key || args.input), 35)}"`;
      }
      return `terminal PTY (${act}) ${oneLine(args.pty_id, 12, "")}`.trim();
    }
    case "execute_code_rpc":
      return `menjalankan skrip Programmatic Tool Calling (${oneLine(args.language || "javascript", 12)})`;
    case "vision_analyze":
      return `memeriksa visual ${oneLine(path.basename(args.path || ""), 35)}${args.page ? ` (hal. ${args.page})` : ""}`;
    case "extract_document":
      return `mengekstrak dokumen ${oneLine(path.basename(args.path || ""), 40)}`;
    case "tts_speak":
      return `membuat pesan suara (${oneLine(args.voice || "id-female", 20)}): "${oneLine(args.text, 45)}"`;
    case "react_message":
      return `memberi reaksi ${oneLine(args.emoji || "👍", 8)} pada pesan`;
    case "skills_hub":
      return `Skills Hub (${oneLine(args.action || "search", 10)}): ${oneLine(args.source || args.query || args.name || "", 45)}`;
    case "tool_search":
      return `mencari katalog tool "${oneLine(args.query, 45, "semua")}"`;
    case "run_code": {
      const firstLine = oneLine(
        String(args.code || "")
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith("//") && !l.startsWith("#") && !l.startsWith("/*")) || "",
        70
      );
      return `menjalankan ${oneLine(args.language || "kode", 12)}: ${firstLine}`;
    }
    case "web_search":
      return `mencari "${oneLine(args.query, 70)}"`;
    case "read_url":
      return `membaca ${oneLine(args.url, 70)}`;
    case "http_request":
      return `${oneLine((args.method || "GET").toUpperCase(), 8)} ${oneLine(args.url, 70)}`;
    case "read":
    case "file_read": {
      const fp = args.file_path || args.path || "";
      return `membaca ${oneLine(path.basename(fp) || fp, 40)}`;
    }
    case "write":
    case "file_write": {
      const fp = args.file_path || args.path || "";
      return `menulis ${oneLine(path.basename(fp) || fp, 40)} (${Buffer.byteLength(String(args.content || ""))} byte)`;
    }
    case "edit":
    case "file_edit": {
      const fp = args.file_path || args.path || "";
      const count = Array.isArray(args.edits) ? ` (${args.edits.length} blok)` : args.replace_all ? " (replace_all)" : "";
      return `mengedit ${oneLine(path.basename(fp) || fp, 40)}${count}`;
    }
    case "apply_patch": {
      const patchTxt = String(args.input || args.patch || "");
      const headers = patchTxt.match(/^\*\*\*\s*(?:Update|Add|Delete|Move)\s+File:\s*(.+)$/gm) || [];
      const firstFile = headers[0]
        ? path.basename(headers[0].replace(/^\*\*\*\s*(?:Update|Add|Delete|Move)\s+File:\s*/, "").split("->")[0].trim())
        : "kode";
      const extra = headers.length > 1 ? ` (+${headers.length - 1} file lain)` : "";
      return `menerapkan patch V4A pada ${oneLine(firstFile, 35)}${extra}`;
    }
    case "todo_write":
    case "todo_list": {
      if (args.clear) return "membersihkan daftar tugas";
      if (!Array.isArray(args.todos)) return "membaca daftar rencana tugas";
      return `memperbarui rencana tugas (${args.todos.length} item)`;
    }
    case "memory": {
      if (Array.isArray(args.operations)) return `memperbarui memori sesi (${args.operations.length} operasi)`;
      const act = oneLine(args.action || "read", 12);
      const tgt = oneLine(args.target || "notes", 12);
      return `mengelola memori sesi (${act} -> ${tgt})`;
    }
    case "workspace_undo":
      return args.action === "list"
        ? "melihat riwayat snapshot undo"
        : `membatalkan perubahan file ${args.path ? oneLine(path.basename(args.path), 30) : "terakhir"}`;
    case "glob":
      return `mencari file "${oneLine(args.pattern, 40)}"${args.path ? ` di ${oneLine(path.basename(args.path) || args.path, 25)}` : ""}`;
    case "grep":
      return `grep "${oneLine(args.pattern, 45)}"${args.include ? ` (${oneLine(args.include, 18)})` : ""}`;
    case "file_list":
      return `daftar isi ${oneLine(args.path || ".", 40)}`;
    case "code_search":
      return `mencari kode "${oneLine(args.query, 45)}"${args.file_pattern ? ` (${oneLine(args.file_pattern, 15)})` : ""}`;
    case "lsp":
    case "code_intel": {
      const act = String(args.action || args.operation || "symbols").toLowerCase();
      const sym = oneLine(args.symbol || args.query || (args.line ? `L${args.line}` : ""), 35);
      const rawTgt = args.path || args.filePath || args.file_path || "work";
      const tgt = oneLine(path.basename(rawTgt) || rawTgt, 35);
      if (act.includes("def")) return `mencari definisi simbol \`${sym}\``;
      if (act.includes("ref") || act.includes("call")) return `melacak referensi simbol \`${sym}\``;
      if (act.includes("diag") || act === "typecheck") return `menjalankan typecheck & diagnostik proyek (${tgt})`;
      return `memetakan simbol AST (${tgt})`;
    }
    case "system_info":
      return "mengecek kondisi server";
    case "start_web_preview":
      return `membuka preview web di port ${oneLine(args.port, 6)}`;
    case "create_reminder": {
      const kapan = args.at
        ? `pada ${oneLine(args.at, 20)}`
        : `${oneLine(args.minutes_from_now, 6)} menit lagi`;
      const ulang = args.repeat && args.repeat !== "none" ? ` (${oneLine(args.repeat, 10)})` : "";
      return `menjadwalkan pengingat ${kapan}${ulang}: ${oneLine(args.message, 50)}`;
    }
    case "create_watchdog":
      return `memantau ${oneLine(args.url, 60)}${args.auto_heal_task ? " (self-healing)" : ""}`;
    case "schedule_agent_task": {
      const kapan = args.at
        ? `pada ${oneLine(args.at, 20)}`
        : args.minutes_from_now
        ? `${oneLine(args.minutes_from_now, 6)} menit lagi`
        : args.every_minutes
        ? `tiap ${oneLine(args.every_minutes, 6)} menit`
        : "berkala";
      const ulang = args.every_minutes
        ? ` (tiap ${oneLine(args.every_minutes, 6)}m)`
        : args.repeat && args.repeat !== "none"
        ? ` (${oneLine(args.repeat, 10)})`
        : "";
      return `menjadwalkan tugas otonom ${kapan}${ulang}: ${oneLine(args.task, 50)}`;
    }
    case "list_tasks":
      return "memeriksa daftar tugas terjadwal & pengingat aktif";
    case "cancel_task":
      return `membatalkan tugas terjadwal ${oneLine(args.task_id, 28, "?")}`;
    case "search_knowledge":
      return `mencari semantik "${oneLine(args.query, 50)}"${args.source ? ` di ${oneLine(args.source, 20)}` : ""}`;
    case "save_knowledge":
      return `menyimpan pengetahuan "${oneLine(args.title || "catatan", 45)}" ke memori semantik`;
    case "ask_user":
      return `menunggu jawaban user: "${oneLine(args.question, 60)}"${args.include_desktop ? " (🖥️ + live desktop)" : ""}${Array.isArray(args.options) && args.options.length ? ` (${args.options.length} opsi)` : ""}`;
    case "computer_use": {
      const act = oneLine(args.action || "desktop", 20);
      if (act === "open_url") return `membuka ${oneLine(args.url, 55)} di komputer virtual`;
      if (act === "click_text") {
        const lbl = oneLine(args.target_text || args.text || "", 35);
        return `mengklik elemen "${lbl}" di komputer${args.input_text ? ` + ketik "${oneLine(maskSecret(args.input_text), 25)}"` : ""}`;
      }
      if (act === "click" || act === "double_click" || act === "right_click") {
        return `${act} komputer di (${args.x ?? "?"}, ${args.y ?? "?"})${args.text ? ` + ketik "${oneLine(maskSecret(args.text), 25)}"` : ""}`;
      }
      if (act === "type") return `mengetik di komputer: "${oneLine(maskSecret(args.text), 40)}"`;
      if (act === "key") return `menekan tombol '${oneLine(args.key, 25)}' di komputer`;
      if (act === "start_desktop") return "menyalakan & membuat link Live Desktop";
      if (act === "screenshot") return "memotret layar komputer virtual";
      return `komputer virtual: ${act}`;
    }
    case "analyze_video_reference":
      return `menganalisis gaya video referensi ${oneLine(path.basename(args.video_path || ""), 30)}`;
    case "media_download":
      return `mengunduh media dari ${oneLine(args.url, 70)}`;
    case "render_remotion_video": {
      const bagian = [];
      if (args.title) bagian.push(oneLine(args.title, 30));
      if (args.duration_seconds) bagian.push(`${args.duration_seconds}s`);
      if (args.fps) bagian.push(`${args.fps}fps`);
      if (args.tts_lines?.length) bagian.push(`${args.tts_lines.length} baris naskah`);
      else if (args.tts_text) bagian.push(`${oneLine(args.tts_text, 24)}...`);
      return `merender video ${bagian.join(" · ") || "(tanpa judul)"}`;
    }
    case "record_decision":
      return `mencatat keputusan: "${oneLine(args.decision, 60)}"`;
    case "forget_decision":
      return `mencabut keputusan #${args.id ?? "?"}`;
    case "update_project_context":
      return `memperbarui status proyek: "${oneLine(args.summary, 60)}"`;
    case "search_raw_memory":
      return `mencari arsip obrolan "${oneLine(args.query, 40)}"`;
    case "delegate_task":
      return `mendelegasikan ke subagent ${oneLine(args.role || "coder", 12)}${args.background ? " (background)" : ""}: "${oneLine(args.task, 50)}"`;
    case "delegate_parallel_tasks": {
      const list = Array.isArray(args.tasks) ? args.tasks : [];
      const roles = list.map((t) => oneLine(t?.role || "agent", 12)).join(", ");
      return `menjalankan ${list.length} subagent paralel${args.background ? " (background)" : ""} (${roles || "swarm"})`;
    }
    case "list_agents":
      return "memeriksa daftar subagent aktif & kapasitas slot";
    case "send_message":
      return `mengirim arahan ke subagent ${oneLine(args.agent_id, 16, "?")}: "${oneLine(args.message, 45)}"`;
    case "wait_agent": {
      const ids = Array.isArray(args.agent_ids) && args.agent_ids.length ? args.agent_ids.join(", ") : "semua subagent aktif";
      return `menunggu subagent (${oneLine(args.mode || "all", 5)}): ${oneLine(ids, 40)}`;
    }
    case "interrupt_agent":
      return `menghentikan subagent ${oneLine(args.agent_id, 16, "?")}${args.reason ? ` (${oneLine(args.reason, 30)})` : ""}`;
    case "manage_worktree": {
      const act = String(args.action || "list").toLowerCase();
      const target = oneLine(args.agent_id || args.worktree_id || "semua", 20);
      if (act === "merge") return `menggabungkan worktree ${target} ke repo utama`;
      if (act === "diff") return `memeriksa diff worktree ${target}`;
      if (act === "cleanup") return `membersihkan worktree ${target}`;
      return "memeriksa daftar Git worktree aktif";
    }
    case "swarm_post":
      return `memposting [${oneLine(args.kind || "status", 10)}] ke Swarm Board: "${oneLine(args.message, 45)}"`;
    case "swarm_read":
      return "membaca pembaruan & status subagent di Swarm Board";
    case "send_photo":
      return `mengirim foto ${oneLine(path.basename(args.file_path || ""), 30)} ke Telegram`;
    case "send_file":
      return `mengirim file ${oneLine(path.basename(args.file_path || ""), 30)} ke Telegram`;
    case "read_skill":
      return `mempelajari panduan skill \`${args.skill_name || ""}\``;
    case "save_skill":
      return `merekam keahlian baru: ${oneLine(args.name || "", 30)}`;
    default: {
      if (name === "sequentialthinking" || name === "sequential_thinking") {
        const step = args.thoughtNumber ? ` (langkah ${args.thoughtNumber}/${args.totalThoughts || '?'})` : "";
        const preview = args.thought ? `: "${oneLine(args.thought, 40)}"` : "";
        return `berpikir mendalam${step}${preview}`;
      }
      if (name.startsWith("browser_")) {
        if (name === "browser_navigate") return `membuka web ${oneLine(args.url || "", 50)}`;
        if (name === "browser_take_screenshot") return "mengambil screenshot layar web";
        if (name === "browser_click") return `mengklik elemen di web (${oneLine(args.selector || "", 30)})`;
        if (name === "browser_type") return `mengetik teks di web (${oneLine(args.selector || "", 25)})`;
        if (name === "browser_fill_form") return "mengisi form di halaman web";
        if (name === "browser_snapshot") return "memeriksa struktur elemen halaman web";
        if (name === "browser_wait_for") return "menunggu halaman web merespon";
        return `menjalankan browser: ${name.replace("browser_", "")}`;
      }
      return oneLine(maskSecret(`${name} ${JSON.stringify(args)}`), 90, name);
    }
  }
}


module.exports = { describeToolCall };
