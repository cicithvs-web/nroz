/**
 * lib/doomLoopGuard.js — Smart Anti-Doom-Loop Detector (Gaya Claude Code / Codex / Hermes / OpenHands)
 *
 * Membiarkan AI bekerja TANPA BATAS LANGKAH (500–1.000+ ronde) selama AI benar-benar produktif
 * (mis. edit kode -> jalankan test -> perbaiki error -> test ulang -> cek hasil baru),
 * namun otomatis menegur & mengerem jika AI terjebak "Doom Loop" (mengulang panggilan tool + argumen
 * yang 100% identik berkali-kali dengan hasil yang sama persis tanpa kemajuan).
 */

const crypto = require("crypto");

function shortHash(text) {
  return crypto.createHash("sha1").update(String(text || "")).digest("hex").slice(0, 16);
}

function canonicalizeArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object") return String(rawArgs ?? "");
  if (Array.isArray(rawArgs)) return `[${rawArgs.map(canonicalizeArgs).join(",")}]`;
  const keys = Object.keys(rawArgs).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(rawArgs[k])}`).join(",")}}`;
}

/**
 * Membuat pelacak Doom-Loop untuk 1 giliran agent / subagent.
 * @param {object} [opts]
 * @param {number} [opts.warnThreshold=3] - Jumlah pengulangan identik berturut-turut sebelum menyuntikkan teguran strategi
 * @param {number} [opts.abortThreshold=6] - Jumlah pengulangan identik berturut-turut sebelum menghentikan paksa loop macet
 */
function createDoomLoopTracker({ warnThreshold = 3, abortThreshold = 6 } = {}) {
  const history = []; // [{ callSig, fullSig, summary }]
  let consecutiveIdentical = 0;
  let lastWarnedAt = 0;

  /**
   * Daftarkan 1 ronde eksekusi tool beserta hasilnya.
   * @param {Array<{ name: string, args: object, result: string, ok?: boolean }>} executedCalls
   * @returns {{ status: "ok" | "warn" | "abort", streak: number, warningMessage?: string, reason?: string }}
   */
  function recordRound(executedCalls = []) {
    if (!Array.isArray(executedCalls) || executedCalls.length === 0) {
      return { status: "ok", streak: 0 };
    }

    const callParts = executedCalls.map((c) => `${c.name}:${canonicalizeArgs(c.args)}`);
    const resultParts = executedCalls.map((c) => {
      // Abaikan timestamp/angka acak kecil di ujung namun tangkap perubahan substansial output
      const cleanRes = String(c.result || "")
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<ts>")
        .slice(0, 500);
      return `${c.ok === false ? "E" : "O"}:${cleanRes}`;
    });

    const callSig = shortHash(callParts.join("||"));
    const fullSig = shortHash(`${callParts.join("||")}==>${resultParts.join("||")}`);
    const summary = executedCalls.map((c) => c.name).join(", ");

    const prev = history[history.length - 1];
    if (prev && (prev.fullSig === fullSig || (prev.callSig === callSig && executedCalls.every((c) => c.ok === false)))) {
      consecutiveIdentical += 1;
    } else {
      consecutiveIdentical = 1;
    }

    history.push({ callSig, fullSig, summary });
    if (history.length > 24) history.shift();

    // Deteksi pola bolak-balik 2 langkah macet (A -> B -> A -> B -> A -> B dengan hasil identik)
    let pingPongCycles = 0;
    if (history.length >= 6) {
      const n = history.length;
      const a = history[n - 1].fullSig;
      const b = history[n - 2].fullSig;
      if (
        a !== b &&
        history[n - 3].fullSig === a &&
        history[n - 4].fullSig === b &&
        history[n - 5].fullSig === a &&
        history[n - 6].fullSig === b
      ) {
        pingPongCycles = 3;
        if (
          history.length >= 10 &&
          history[n - 7].fullSig === a &&
          history[n - 8].fullSig === b &&
          history[n - 9].fullSig === a &&
          history[n - 10].fullSig === b
        ) {
          pingPongCycles = 5;
        }
      }
    }

    if (consecutiveIdentical >= abortThreshold || pingPongCycles >= 5) {
      const streakVal = Math.max(consecutiveIdentical, pingPongCycles * 2);
      return {
        status: "abort",
        streak: streakVal,
        reason: `Terdeteksi perulangan identik tanpa kemajuan sebanyak ${streakVal} langkah pada tool (${summary}).`
      };
    }

    if ((consecutiveIdentical === warnThreshold || pingPongCycles === 3) && lastWarnedAt !== history.length) {
      lastWarnedAt = history.length;
      const streakVal = Math.max(consecutiveIdentical, pingPongCycles * 2);
      return {
        status: "warn",
        streak: streakVal,
        warningMessage:
          `<memory-context>[⚠️ PERINGATAN ANTI-DOOM-LOOP: Kamu baru saja mengulang panggilan tool (${summary}) dengan argumen dan hasil yang 100% identik sebanyak ${streakVal} langkah berturut-turut tanpa kemajuan! ` +
          `DILARANG mengulangi perintah yang sama persis lagi. Baca ulang pesan error/kode sumbernya, periksa asumsi yang salah, ganti strategi penyelesaian, atau gunakan ask_user bila memang membutuhkan konfirmasi user.]</memory-context>`
      };
    }

    return { status: "ok", streak: consecutiveIdentical };
  }

  function reset() {
    history.length = 0;
    consecutiveIdentical = 0;
    lastWarnedAt = 0;
  }

  return { recordRound, reset };
}

module.exports = { createDoomLoopTracker };
