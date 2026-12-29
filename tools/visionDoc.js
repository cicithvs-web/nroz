/**
 * tools/visionDoc.js — Multimodal Vision Inspector (`vision_analyze`) & Smart Document Extractor (`extract_document`)
 *
 * Mengadopsi `vision_tools.py` & `read_extract.py` dari NousResearch/hermes-agent:
 *   1. `vision_analyze`: memungkinkan AI "melihat" sendiri gambar lokal (`.png`, `.jpg`, `.webp`, `.gif`)
 *      maupun merender halaman PDF (`.pdf`) di `/workspace` untuk QA visual grafik/UI/poster/3D render atau OCR!
 *   2. `extract_document`: mengekstrak teks & tabel Markdown bersih dari dokumen `.pdf`, `.docx`, `.xlsx`, `.pptx`,
 *      `.csv`, dan `.html` di `/workspace` lengkap dengan Spillover Guard untuk dokumen panjang.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { resolveFilePath, isSensitiveFile, truncateWithSpill } = require("./common");

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

const VISION_COMPRESS_MIN_BYTES = Number(process.env.VISION_COMPRESS_MIN_BYTES) || 150 * 1024;
const VISION_MAX_DIM = Math.max(512, Number(process.env.VISION_MAX_DIM) || 1280);
const VISION_JPEG_QUALITY = Math.max(50, Math.min(95, Number(process.env.VISION_JPEG_QUALITY) || 82));
const VISION_TIMEOUT_MS = Math.max(10_000, Number(process.env.VISION_TIMEOUT_MS) || 30_000);

const PYTHON_VISION_COMPRESS = `
import sys, io
from PIL import Image
raw = sys.stdin.buffer.read()
max_dim = int(sys.argv[1])
qual = int(sys.argv[2])
im = Image.open(io.BytesIO(raw))
if getattr(im, "n_frames", 1) > 1:
    im.seek(0)
if max(im.size) > max_dim:
    im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
    bg = Image.new("RGB", im.size, (255, 255, 255))
    rgba = im.convert("RGBA")
    bg.paste(rgba, mask=rgba.split()[-1])
    im = bg
elif im.mode != "RGB":
    im = im.convert("RGB")
out = io.BytesIO()
im.save(out, format="JPEG", quality=qual, optimize=True)
sys.stdout.buffer.write(out.getvalue())
`;

/**
 * Mengompresi & mengecilkan gambar screenshot berukuran besar (>150 KB) menjadi JPEG ringan
 * (maks 1280px, kualitas 82) sebelum base64 agar payload Vision turun 4-8x dan tidak mudah timeout.
 */
function compressImageForVision(imgBuffer, mime, { minBytes = VISION_COMPRESS_MIN_BYTES, maxDim = VISION_MAX_DIM, quality = VISION_JPEG_QUALITY } = {}) {
  if (!Buffer.isBuffer(imgBuffer) || imgBuffer.length <= minBytes || mime === "image/gif") {
    return { buffer: imgBuffer, mime, compressed: false };
  }
  try {
    const out = execFileSync("python3", ["-c", PYTHON_VISION_COMPRESS, String(maxDim), String(quality)], {
      input: imgBuffer,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 8_000,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (Buffer.isBuffer(out) && out.length > 0 && out.length < imgBuffer.length) {
      return { buffer: out, mime: "image/jpeg", compressed: true, origBytes: imgBuffer.length, newBytes: out.length };
    }
  } catch (_) {}
  return { buffer: imgBuffer, mime, compressed: false };
}

function getActiveLlm(context = {}) {
  let activeClient = context.client || null;
  const envVisionModel = (process.env.VISION_MODEL || "").trim();
  let activeModel = envVisionModel || context.model || null;
  let createWithRetry = null;
  try {
    const cfgMod = require("../bot/config");
    createWithRetry = cfgMod.createChatCompletionWithRetry || null;
    activeModel = activeModel || cfgMod.getConfig()?.model;
    if (typeof cfgMod.getClientForModel === "function" && activeModel) {
      const resolved = cfgMod.getClientForModel(activeModel, activeClient || cfgMod.getClient());
      activeClient = resolved.client;
    } else {
      activeClient = activeClient || cfgMod.getClient();
    }
  } catch (_) {}
  return { activeClient, activeModel, createWithRetry };
}

/** Render satu halaman PDF menjadi buffer PNG menggunakan `pdftoppm` (poppler-utils). */
function renderPdfPageToPng(pdfPath, pageNum = 1) {
  const p = Math.max(1, Math.round(Number(pageNum) || 1));
  const tmpPrefix = path.join(os.tmpdir(), `nroz_pdfvis_${process.pid}_${Date.now()}`);
  try {
    execFileSync(
      "pdftoppm",
      ["-png", "-r", "150", "-f", String(p), "-l", String(p), "-singlefile", pdfPath, tmpPrefix],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }
    );
    const outPng = `${tmpPrefix}.png`;
    if (!fs.existsSync(outPng)) {
      throw new Error(`Halaman ${p} tidak ditemukan di PDF.`);
    }
    const buf = fs.readFileSync(outPng);
    fs.unlinkSync(outPng);
    return buf;
  } finally {
    try {
      if (fs.existsSync(`${tmpPrefix}.png`)) fs.unlinkSync(`${tmpPrefix}.png`);
    } catch (_) {}
  }
}

/**
 * Tool: vision_analyze
 */
async function toolVisionAnalyze(args = {}) {
  const rawPath = String(args.path || "").trim();
  if (!rawPath) return "❌ Parameter 'path' file gambar/PDF di /workspace wajib diisi.";

  const sessionId = String(args.sessionId || "default");
  const guard = resolveFilePath(rawPath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  if (isSensitiveFile(guard.path)) return "⛔ File sensitif tidak diizinkan.";
  if (!fs.existsSync(guard.path) || !fs.statSync(guard.path).isFile()) {
    return `❌ File tidak ditemukan: ${rawPath}`;
  }

  const ext = path.extname(guard.path).toLowerCase();
  let imgBuffer;
  let mime = MIME_BY_EXT[ext];
  let sourceLabel = rawPath;

  try {
    if (ext === ".pdf") {
      const page = Number(args.page) || 1;
      imgBuffer = renderPdfPageToPng(guard.path, page);
      mime = "image/png";
      sourceLabel = `${rawPath} (halaman ${page})`;
    } else if (mime) {
      const st = fs.statSync(guard.path);
      if (st.size > 15 * 1024 * 1024) {
        return `❌ Ukuran gambar terlalu besar (${(st.size / 1048576).toFixed(1)} MB > batas 15 MB). Kecilkan resolusinya terlebih dahulu.`;
      }
      imgBuffer = fs.readFileSync(guard.path);
    } else {
      return `❌ Format '${ext}' belum didukung vision_analyze. Gunakan .png, .jpg, .jpeg, .webp, .gif, atau .pdf.`;
    }
  } catch (err) {
    return `❌ Gagal menyiapkan gambar dari ${rawPath}: ${err.message}`;
  }

  const prepared = compressImageForVision(imgBuffer, mime);
  const sendBuf = prepared.buffer;
  const sendMime = prepared.mime;

  const { activeClient, activeModel, createWithRetry } = getActiveLlm(args);
  if (!activeClient || !activeModel) {
    return "❌ Client/model LLM belum dikonfigurasi untuk analisis Vision.";
  }

  const question =
    String(args.question || args.prompt || "").trim() ||
    "Periksa gambar ini secara teliti: deskripsikan isi utamanya, baca teks/angka penting yang terlihat, dan sebutkan jika ada cacat visual (teks terpotong, tumpang tindih, kontras buruk, atau elemen rusak).";

  const payload = {
    model: activeModel,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: question },
          {
            type: "image_url",
            image_url: { url: `data:${sendMime};base64,${sendBuf.toString("base64")}` }
          }
        ]
      }
    ],
    stream: false
  };

  try {
    const useCascade = typeof createWithRetry === "function" && !args._skipCascadeForTest;
    const res = useCascade
      ? await createWithRetry(activeClient, payload, {
          maxAttempts: 2,
          baseDelayMs: 800,
          label: "Vision",
          reqOpts: { timeout: VISION_TIMEOUT_MS, sessionId }
        })
      : await activeClient.chat.completions.create(payload, {
          timeout: VISION_TIMEOUT_MS,
          maxRetries: 1,
          sessionId
        });
    const analysis = res?.choices?.[0]?.message?.content?.trim();
    if (!analysis) return "⚠️ Model tidak mengembalikan deskripsi visual.";
    return `👁️ **[Hasil Analisis Visual: ${sourceLabel}]**\n\n${analysis}`;
  } catch (err) {
    return `❌ Gagal menganalisis gambar dengan model '${activeModel}': ${err.message}`;
  }
}

/**
 * Ekstraktor dokumen multi-format menggunakan Python / poppler (tersedia di Host & Golden Sandbox).
 */
const PYTHON_DOC_EXTRACTOR = `
import sys, os, csv

fpath = sys.argv[1]
ext = os.path.splitext(fpath)[1].lower()
start_p = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 1
end_p = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else 0

def md_table(rows):
    clean = [[str(c if c is not None else "").replace("\\n", " ").strip() for c in r] for r in rows if any(c is not None and str(c).strip() for c in r)]
    if not clean:
        return ""
    cols = max(len(r) for r in clean)
    norm = [r + [""] * (cols - len(r)) for r in clean]
    out = ["| " + " | ".join(norm[0]) + " |", "| " + " | ".join(["---"] * cols) + " |"]
    for r in norm[1:]:
        out.append("| " + " | ".join(r) + " |")
    return "\\n".join(out)

if ext == ".pdf":
    try:
        import pdfplumber
        parts = []
        with pdfplumber.open(fpath) as pdf:
            total = len(pdf.pages)
            hi = min(total, end_p) if end_p > 0 else total
            for idx in range(max(1, start_p) - 1, hi):
                page = pdf.pages[idx]
                txt = (page.extract_text() or "").strip()
                tbls = page.extract_tables() or []
                block = [f"## Halaman {idx + 1} / {total}"]
                if txt:
                    block.append(txt)
                for t in tbls:
                    mt = md_table(t)
                    if mt:
                        block.append(mt)
                parts.append("\\n\\n".join(block))
        print("\\n\\n".join(parts))
        sys.exit(0)
    except Exception:
        from pypdf import PdfReader
        reader = PdfReader(fpath)
        total = len(reader.pages)
        hi = min(total, end_p) if end_p > 0 else total
        parts = []
        for idx in range(max(1, start_p) - 1, hi):
            parts.append(f"## Halaman {idx + 1} / {total}\\n" + (reader.pages[idx].extract_text() or "").strip())
        print("\\n\\n".join(parts))
elif ext == ".docx":
    import docx
    doc = docx.Document(fpath)
    out = []
    for p in doc.paragraphs:
        if p.text.strip():
            out.append(p.text.strip())
    for t in doc.tables:
        rows = [[c.text.strip() for c in row.cells] for row in t.rows]
        mt = md_table(rows)
        if mt:
            out.append(mt)
    print("\\n\\n".join(out))
elif ext in (".xlsx", ".xlsm"):
    import openpyxl
    wb = openpyxl.load_workbook(fpath, data_only=True, read_only=True)
    out = []
    for name in wb.sheetnames:
        ws = wb[name]
        rows = []
        for idx, row in enumerate(ws.iter_rows(values_only=True)):
            if idx >= 200:
                rows.append(["...(dipotong di 200 baris)..."])
                break
            rows.append(list(row))
        mt = md_table(rows)
        out.append(f"## Sheet: {name}\\n\\n" + (mt or "(kosong)"))
    print("\\n\\n".join(out))
elif ext == ".pptx":
    from pptx import Presentation
    prs = Presentation(fpath)
    out = []
    for i, slide in enumerate(prs.slides, 1):
        texts = [sh.text.strip() for sh in slide.shapes if hasattr(sh, "text") and sh.text.strip()]
        out.append(f"## Slide {i}\\n" + ("\\n".join(texts) if texts else "(tanpa teks)"))
    print("\\n\\n".join(out))
elif ext in (".csv", ".tsv"):
    delim = "\\t" if ext == ".tsv" else ","
    with open(fpath, "r", encoding="utf-8", errors="replace") as f:
        reader = csv.reader(f, delimiter=delim)
        rows = []
        for idx, r in enumerate(reader):
            if idx >= 200:
                break
            rows.append(r)
    print(md_table(rows))
else:
    with open(fpath, "r", encoding="utf-8", errors="replace") as f:
        print(f.read())
`.trim();

/**
 * Tool: extract_document
 */
async function toolExtractDocument(args = {}) {
  const rawPath = String(args.path || "").trim();
  if (!rawPath) return "❌ Parameter 'path' file dokumen di /workspace wajib diisi.";

  const sessionId = String(args.sessionId || "default");
  const guard = resolveFilePath(rawPath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  if (isSensitiveFile(guard.path)) return "⛔ File sensitif tidak diizinkan.";
  if (!fs.existsSync(guard.path) || !fs.statSync(guard.path).isFile()) {
    return `❌ File tidak ditemukan: ${rawPath}`;
  }

  const ext = path.extname(guard.path).toLowerCase();
  const limit = Math.min(Math.max(Number(args.max_chars) || 10_000, 1500), 30_000);
  const startPage = Math.max(1, Number(args.start_page) || 1);
  const endPage = Math.max(0, Number(args.end_page) || 0);

  let extracted = "";
  try {
    extracted = execFileSync(
      "python3",
      ["-c", PYTHON_DOC_EXTRACTOR, guard.path, String(startPage), String(endPage)],
      { encoding: "utf-8", timeout: 45_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  } catch (pyErr) {
    if (ext === ".pdf") {
      try {
        const pdfArgs = ["-layout"];
        if (startPage > 1) pdfArgs.push("-f", String(startPage));
        if (endPage > 0) pdfArgs.push("-l", String(endPage));
        pdfArgs.push(guard.path, "-");
        extracted = execFileSync("pdftotext", pdfArgs, {
          encoding: "utf-8",
          timeout: 30_000,
          maxBuffer: 16 * 1024 * 1024
        }).trim();
      } catch (e2) {
        return `❌ Gagal mengekstrak PDF '${rawPath}': ${e2.message}`;
      }
    } else {
      return `❌ Gagal mengekstrak dokumen '${rawPath}': ${pyErr.message}`;
    }
  }

  if (!extracted || extracted.replace(/## Halaman \d+ \/ \d+/g, "").trim().length === 0) {
    if (ext === ".pdf") {
      return (
        `⚠️ PDF '${rawPath}' tidak mengandung lapisan teks digital (kemungkinan hasil scan gambar).\n` +
        `💡 Gunakan tool \`vision_analyze({ path: "${rawPath}", page: 1 })\` untuk membacanya secara visual!`
      );
    }
    return `⚠️ Dokumen '${rawPath}' kosong atau tidak memiliki teks yang dapat diekstrak.`;
  }

  return truncateWithSpill(`📄 **[Ekstraksi Dokumen: ${rawPath}]**\n\n${extracted}`, {
    sessionId,
    label: "doc",
    limit
  });
}

module.exports = {
  toolVisionAnalyze,
  toolExtractDocument,
  renderPdfPageToPng,
  compressImageForVision,
  VISION_COMPRESS_MIN_BYTES,
  VISION_MAX_DIM,
  VISION_TIMEOUT_MS
};
