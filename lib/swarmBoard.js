/**
 * lib/swarmBoard.js — Live Swarm Message Bus & Shared Blackboard per Sesi
 *
 * Menghubungkan Lead Agent dan seluruh Subagent paralel secara real-time:
 * - Setiap subagent/Lead dapat memposting `artifact` (endpoint/schema/export), `decision`,
 *   `question`, `blocker`, atau `status` lewat `swarm_post`.
 * - Setiap subagent/Lead dapat memeriksa papan & status saudara aktif lewat `swarm_read`.
 * - `formatSwarmDeltaForAgent()` menyediakan pembaruan delta `<swarm-updates>` yang otomatis
 *   disuntikkan ke ronde berikutnya subagent saudara agar tidak ada subagent yang "buta".
 * - Disimpan atomik di `/workspace/<sessionId>/.memory/swarm_board.json`.
 */

const fs = require("fs");
const { resolveInWorkspace } = require("./pathGuard");
const { writeTextAtomic } = require("./atomicFile");

const VALID_KINDS = new Set(["artifact", "decision", "question", "blocker", "status"]);
const MAX_POSTS_PER_SESSION = 120;
const MAX_MESSAGE_CHARS = 1200;

/** sessionId -> { seq: number, posts: Array<Post>, members: Map<agentId, Member> } */
const sessionBoards = new Map();

function getBoardDiskPath(sessionId) {
  const g = resolveInWorkspace("/workspace/.memory/swarm_board.json", String(sessionId || "default"));
  return g.ok ? g.path : null;
}

function getOrLoadBoard(sessionId) {
  const sid = String(sessionId || "default");
  let board = sessionBoards.get(sid);
  if (board) return board;

  board = { seq: 0, posts: [], members: new Map() };
  try {
    const p = getBoardDiskPath(sid);
    if (p && fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf-8"));
      if (parsed && Array.isArray(parsed.posts)) {
        board.posts = parsed.posts.slice(-MAX_POSTS_PER_SESSION);
        board.seq = Number(parsed.seq) || board.posts.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0);
      }
    }
  } catch (_) {}

  sessionBoards.set(sid, board);
  return board;
}

function persistBoard(sessionId, board) {
  try {
    const p = getBoardDiskPath(sessionId);
    if (!p) return;
    writeTextAtomic(
      p,
      JSON.stringify({
        seq: board.seq,
        updatedAt: Date.now(),
        posts: board.posts.slice(-MAX_POSTS_PER_SESSION)
      })
    );
  } catch (_) {}
}

function registerSwarmMember(sessionId, { agentId, role, swarmId = null, worktree = null, taskPreview = "" }) {
  const board = getOrLoadBoard(sessionId);
  board.members.set(String(agentId), {
    agentId: String(agentId),
    role: String(role || "general"),
    swarmId: swarmId || null,
    worktree: worktree || null,
    taskPreview: String(taskPreview || "").replace(/\s+/g, " ").trim().slice(0, 140),
    status: "running",
    currentStep: "memulai tugas",
    filesTouched: [],
    startedAt: Date.now(),
    updatedAt: Date.now()
  });
}

function updateSwarmMember(sessionId, agentId, patch = {}) {
  const board = getOrLoadBoard(sessionId);
  const m = board.members.get(String(agentId));
  if (!m) return;
  if (patch.status) m.status = patch.status;
  if (patch.currentStep) m.currentStep = String(patch.currentStep).slice(0, 140);
  if (patch.fileTouched) {
    const f = String(patch.fileTouched).trim();
    if (f && !m.filesTouched.includes(f)) {
      m.filesTouched.push(f);
      if (m.filesTouched.length > 25) m.filesTouched = m.filesTouched.slice(-25);
    }
  }
  m.updatedAt = Date.now();
}

function finishSwarmMember(sessionId, agentId, { status = "done", summary = "" } = {}) {
  const board = getOrLoadBoard(sessionId);
  const m = board.members.get(String(agentId));
  if (!m) return;
  m.status = status;
  if (summary) m.currentStep = String(summary).replace(/\s+/g, " ").trim().slice(0, 160);
  m.updatedAt = Date.now();
}

function postToSwarmBoard(
  sessionId,
  {
    fromId = "lead",
    fromRole = "lead",
    swarmId = null,
    kind = "status",
    to = null,
    message = "",
    files = []
  } = {}
) {
  const cleanMsg = String(message || "").trim().slice(0, MAX_MESSAGE_CHARS);
  if (!cleanMsg) {
    throw new Error("Parameter 'message' pada swarm_post wajib diisi.");
  }
  const cleanKind = VALID_KINDS.has(String(kind || "").toLowerCase())
    ? String(kind).toLowerCase()
    : "status";
  const cleanFiles = Array.isArray(files)
    ? files.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 12)
    : [];

  const board = getOrLoadBoard(sessionId);
  const post = {
    id: ++board.seq,
    ts: Date.now(),
    swarmId: swarmId || null,
    fromId: String(fromId || "lead"),
    fromRole: String(fromRole || "lead"),
    kind: cleanKind,
    to: to ? String(to).trim().slice(0, 40) : null,
    message: cleanMsg,
    files: cleanFiles
  };

  board.posts.push(post);
  if (board.posts.length > MAX_POSTS_PER_SESSION) {
    board.posts = board.posts.slice(-MAX_POSTS_PER_SESSION);
  }
  for (const f of cleanFiles) {
    updateSwarmMember(sessionId, fromId, { fileTouched: f });
  }
  persistBoard(sessionId, board);
  return post;
}

function getLatestSwarmSeq(sessionId) {
  return getOrLoadBoard(sessionId).seq;
}

/**
 * Mengambil delta pesan baru dari saudara/Lead sejak `sinceId` untuk disuntikkan otomatis
 * ke konteks subagent sebelum ronde LLM berikutnya.
 * @returns {{ nextSeq: number, count: number, block: string }}
 */
function formatSwarmDeltaForAgent(sessionId, { sinceId = 0, selfAgentId = null, selfRole = null } = {}) {
  const board = getOrLoadBoard(sessionId);
  const incoming = board.posts.filter((p) => {
    if (p.id <= sinceId) return false;
    if (selfAgentId && p.fromId === String(selfAgentId)) return false;
    return true;
  });

  if (incoming.length === 0) {
    return { nextSeq: board.seq, count: 0, block: "" };
  }

  const lines = incoming.slice(-12).map((p) => {
    const tag = p.kind.toUpperCase();
    const targetTag = p.to ? ` → @${p.to}` : "";
    const directHint =
      p.to &&
      ((selfAgentId && p.to.toLowerCase() === String(selfAgentId).toLowerCase()) ||
        (selfRole && p.to.toLowerCase() === String(selfRole).toLowerCase()))
        ? " [DITUJUKAN PADAMU]"
        : "";
    const fileNote = p.files && p.files.length ? ` (file: ${p.files.join(", ")})` : "";
    return `- [#${p.id} ${tag}] ${p.fromRole} (${p.fromId})${targetTag}${directHint}: ${p.message}${fileNote}`;
  });

  const block =
    `<swarm-updates>\n` +
    `[Kabar Live dari Subagent Saudara / Lead di Swarm Board — segera sesuaikan kodemu bila ada perubahan antarmuka/keputusan/blocker]:\n` +
    `${lines.join("\n")}\n` +
    `</swarm-updates>`;

  return { nextSeq: board.seq, count: incoming.length, block };
}

/**
 * Membaca ringkasan lengkap papan swarm (anggota aktif + postingan terbaru) untuk `swarm_read`
 * maupun laporan Lead Agent.
 */
function readSwarmBoard(sessionId, { limit = 25, kind = null, sinceId = 0 } = {}) {
  const board = getOrLoadBoard(sessionId);
  const maxItems = Math.max(1, Math.min(Number(limit) || 25, 60));
  const filterKind = kind && VALID_KINDS.has(String(kind).toLowerCase()) ? String(kind).toLowerCase() : null;

  const posts = board.posts
    .filter((p) => p.id > (Number(sinceId) || 0) && (!filterKind || p.kind === filterKind))
    .slice(-maxItems);

  const members = [...board.members.values()].slice(-12);
  return { seq: board.seq, members, posts };
}

function clearSwarmBoard(sessionId) {
  const sid = String(sessionId || "default");
  sessionBoards.delete(sid);
  try {
    const p = getBoardDiskPath(sid);
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

/** Tool: swarm_post */
async function toolSwarmPost(args = {}, context = {}) {
  const sessionId = String(context.sessionId || args.sessionId || "default");
  const fromId = context.subagentId || args.subagentId || "lead";
  const fromRole = context.subagentRole || args.subagentRole || "lead";
  const swarmId = context.swarmId || args.swarmId || null;

  try {
    const post = postToSwarmBoard(sessionId, {
      fromId,
      fromRole,
      swarmId,
      kind: args.kind || "status",
      to: args.to || null,
      message: args.message,
      files: args.files
    });
    return (
      `✅ Diposting ke Swarm Board (#${post.id} · ${post.kind.toUpperCase()}` +
      `${post.to ? ` → @${post.to}` : ""}): "${post.message.slice(0, 140)}". ` +
      `Seluruh subagent aktif lain akan otomatis menerima kabar ini pada ronde berikutnya.`
    );
  } catch (err) {
    return `❌ Gagal memposting ke Swarm Board: ${err.message}`;
  }
}

/** Tool: swarm_read */
async function toolSwarmRead(args = {}, context = {}) {
  const sessionId = String(context.sessionId || args.sessionId || "default");
  const { seq, members, posts } = readSwarmBoard(sessionId, {
    limit: args.limit || 25,
    kind: args.kind || null,
    sinceId: args.since_id || 0
  });

  const sections = [`📡 **Swarm Board (sesi \`${sessionId}\`, seq #${seq})**`];

  if (members.length > 0) {
    const mLines = members.map((m) => {
      const wt = m.worktree ? ` · worktree \`${m.worktree}\`` : "";
      const ft = m.filesTouched.length ? ` · file: ${m.filesTouched.slice(-4).join(", ")}` : "";
      return `- **${m.role}** (\`${m.agentId}\`) [${m.status}] — ${m.currentStep}${wt}${ft}`;
    });
    sections.push(`**Anggota Swarm (${members.length}):**\n${mLines.join("\n")}`);
  }

  if (posts.length === 0) {
    sections.push(`_(Belum ada postingan di Swarm Board yang cocok dengan filter ini.)_`);
  } else {
    const pLines = posts.map((p) => {
      const toTxt = p.to ? ` → @${p.to}` : "";
      const fTxt = p.files && p.files.length ? ` [files: ${p.files.join(", ")}]` : "";
      return `- **#${p.id} [${p.kind.toUpperCase()}]** ${p.fromRole} (\`${p.fromId}\`)${toTxt}: ${p.message}${fTxt}`;
    });
    sections.push(`**Pesan Terbaru (${posts.length}):**\n${pLines.join("\n")}`);
  }

  return sections.join("\n\n");
}

module.exports = {
  VALID_KINDS,
  registerSwarmMember,
  updateSwarmMember,
  finishSwarmMember,
  postToSwarmBoard,
  getLatestSwarmSeq,
  formatSwarmDeltaForAgent,
  readSwarmBoard,
  clearSwarmBoard,
  toolSwarmPost,
  toolSwarmRead
};
