const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  runSubagent,
  spawnBackgroundSubagent,
  runParallelSubagents,
  listLiveSubagents,
  sendMessageToSubagent,
  waitForSubagents,
  interruptSubagent,
  interruptSessionSubagents,
  getMaxActiveSubagents,
  countActiveSubagents,
  getSubagentSystemPrompt,
  SUBAGENT_ALLOWED_TOOL_NAMES
} = require("../subagentManager");
const {
  postToSwarmBoard,
  readSwarmBoard,
  clearSwarmBoard,
  toolSwarmPost,
  toolSwarmRead
} = require("../lib/swarmBoard");
const { TOOL_DEFINITIONS, executeTool } = require("../agentTools");
const { WORKSPACE_BASE } = require("../workspaceMemoryManager");

test("Subagent v3: role planner & reviewer, tool swarm_post/swarm_read aktif di core & subagent", () => {
  assert.ok(SUBAGENT_ALLOWED_TOOL_NAMES.has("swarm_post"));
  assert.ok(SUBAGENT_ALLOWED_TOOL_NAMES.has("swarm_read"));

  const names = TOOL_DEFINITIONS.map((t) => t.function?.name);
  assert.ok(names.includes("swarm_post"), "swarm_post harus ada di TOOL_DEFINITIONS");
  assert.ok(names.includes("swarm_read"), "swarm_read harus ada di TOOL_DEFINITIONS");

  const delDef = TOOL_DEFINITIONS.find((t) => t.function?.name === "delegate_task");
  assert.ok(delDef.function.parameters.properties.verify_command, "delegate_task harus mendukung verify_command");

  const plannerPrompt = getSubagentSystemPrompt("planner");
  assert.match(plannerPrompt, /PLANNER \/ ARCHITECT/);
  assert.match(plannerPrompt, /swarm_post/);

  const reviewerPrompt = getSubagentSystemPrompt("reviewer");
  assert.match(reviewerPrompt, /REVIEWER/);
  assert.match(reviewerPrompt, /swarm_read/);
});

test("Subagent v3: Live Swarm Message Bus & Auto-Injection <swarm-updates> antar saudara paralel", async () => {
  const sid = `test_swarm_v3_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    let backendRound = 0;
    let frontendRound = 0;
    let frontendSawUpdate = false;

    const fakeClient = {
      chat: {
        completions: {
          create: async (params) => {
            const sys = params.messages[0]?.content || "";
            const isBackend = sys.includes("BACKEND");

            if (isBackend) {
              backendRound++;
              if (backendRound === 1) {
                return {
                  choices: [
                    {
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: "call_be_1",
                            type: "function",
                            function: {
                              name: "swarm_post",
                              arguments: JSON.stringify({
                                kind: "artifact",
                                to: "frontend",
                                message: "Endpoint POST /api/orders siap; field respons menggunakan orderId (camelCase)",
                                files: ["/workspace/work/api/orders.js"]
                              })
                            }
                          }
                        ]
                      }
                    }
                  ]
                };
              }
              return { choices: [{ message: { role: "assistant", content: "Backend selesai." } }] };
            }

            // Frontend subagent: ronde 1 tunggu sebentar (panggil swarm_read), ronde 2 harus OTOMATIS menerima <swarm-updates>!
            frontendRound++;
            const allText = params.messages.map((m) => String(m.content || "")).join("\n");
            if (allText.includes("<swarm-updates>") && allText.includes("orderId (camelCase)")) {
              frontendSawUpdate = true;
            }
            if (frontendRound === 1) {
              return {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_fe_1",
                          type: "function",
                          function: { name: "swarm_read", arguments: "{}" }
                        }
                      ]
                    }
                  }
                ]
              };
            }
            return {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: frontendSawUpdate ? "Frontend menyesuaikan ke orderId!" : "Frontend tidak lihat update."
                  }
                }
              ]
            };
          }
        }
      }
    };

    const customExec = async (name, args, ctx) => {
      if (name === "swarm_post") return toolSwarmPost(args, ctx);
      if (name === "swarm_read") {
        await new Promise((r) => setTimeout(r, 40)); // beri kesempatan backend post lebih dulu
        return toolSwarmRead(args, ctx);
      }
      return "OK";
    };

    const results = await runParallelSubagents({
      tasks: [
        { role: "backend", task: "Buat endpoint orders dan umumkan kontrak." },
        { role: "frontend", task: "Buat UI orders sesuai kontrak backend." }
      ],
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: customExec,
      allToolDefinitions: TOOL_DEFINITIONS
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].success, true);
    assert.equal(results[1].success, true);
    assert.equal(frontendSawUpdate, true, "Frontend subagent wajib menerima auto-injection <swarm-updates> dari Backend");

    const boardSnap = readSwarmBoard(sid);
    assert.equal(boardSnap.posts.length, 1);
    assert.equal(boardSnap.posts[0].kind, "artifact");
    assert.equal(boardSnap.members.length, 2);
  } finally {
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Subagent v3: Self-Verification Gate (verify_command) memaksa auto self-correction sebelum pulang", async () => {
  const sid = `test_verify_v3_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    let llmRound = 0;
    let verifyRunCount = 0;
    let sawVerifyFailurePrompt = false;

    const fakeClient = {
      chat: {
        completions: {
          create: async (params) => {
            llmRound++;
            const fullText = params.messages.map((m) => String(m.content || "")).join("\n");
            if (fullText.includes("AUTO-VERIFICATION GATE GAGAL") && fullText.includes("AssertionError: expected 42")) {
              sawVerifyFailurePrompt = true;
            }
            if (llmRound === 1) {
              // Subagent mengira sudah selesai di ronde 1 (padahal test masih gagal!)
              return { choices: [{ message: { role: "assistant", content: "Sudah selesai (percobaan 1)." } }] };
            }
            // Ronde 2: setelah disuapi traceback error, subagent memperbaiki dan selesai
            return { choices: [{ message: { role: "assistant", content: "Bug sudah diperbaiki dan lulus tes!" } }] };
          }
        }
      }
    };

    const fakeExec = async (name, args) => {
      if (name === "bash" && args.command === "npm test") {
        verifyRunCount++;
        if (verifyRunCount === 1) {
          return "FAIL test/app.test.js\nAssertionError: expected 42 got 0\n[exit code: 1]";
        }
        return "PASS test/app.test.js (1 passed)\n[exit code: 0]";
      }
      return "OK";
    };

    const res = await runSubagent({
      role: "coder",
      task: "Perbaiki fungsi hitung agar mengembalikan 42",
      verifyCommand: "npm test",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: fakeExec,
      allToolDefinitions: TOOL_DEFINITIONS
    });

    assert.equal(res.success, true);
    assert.equal(verifyRunCount, 2, "verify_command harus berjalan 2x (gagal 1x -> self-correct -> lulus 1x)");
    assert.equal(sawVerifyFailurePrompt, true, "Subagent harus menerima traceback kegagalan verify_command");
    assert.equal(res.verifyAttempts, 2);
    assert.match(res.report, /Auto-Verify Lulus/);
    assert.match(res.report, /Bug sudah diperbaiki/);
  } finally {
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Subagent v3: executeTool swarm_post & swarm_read berfungsi penuh lewat agentTools", async () => {
  const sid = `test_swarm_tool_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    const postRes = await executeTool(
      "swarm_post",
      { kind: "decision", message: "Gunakan JWT HS256 dengan TTL 24 jam" },
      { sessionId: sid, subagentId: "sub_abc123", subagentRole: "planner" }
    );
    assert.match(postRes, /Diposting ke Swarm Board/);

    const readRes = await executeTool("swarm_read", {}, { sessionId: sid });
    assert.match(readRes, /JWT HS256/);
    assert.match(readRes, /planner/);
    assert.match(readRes, /sub_abc123/);

    // Pastikan postToSwarmBoard & clearSwarmBoard bekerja bersih
    postToSwarmBoard(sid, { fromId: "lead", fromRole: "lead", kind: "status", message: "Mulai integrasi" });
    assert.equal(readSwarmBoard(sid).posts.length, 2);
    clearSwarmBoard(sid);
    assert.equal(readSwarmBoard(sid).posts.length, 0);
  } finally {
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("DeepSeek Harness dsh-subagent: skema 4 control tools terdaftar & kapasitas default 8 (>4 paralel tanpa batas 4)", async () => {
  const names = TOOL_DEFINITIONS.map((t) => t.function?.name);
  assert.ok(names.includes("list_agents"), "list_agents harus ada di TOOL_DEFINITIONS");
  assert.ok(names.includes("send_message"), "send_message harus ada di TOOL_DEFINITIONS");
  assert.ok(names.includes("wait_agent"), "wait_agent harus ada di TOOL_DEFINITIONS");
  assert.ok(names.includes("interrupt_agent"), "interrupt_agent harus ada di TOOL_DEFINITIONS");

  assert.ok(SUBAGENT_ALLOWED_TOOL_NAMES.has("list_agents"));
  assert.ok(SUBAGENT_ALLOWED_TOOL_NAMES.has("send_message"));
  assert.equal(SUBAGENT_ALLOWED_TOOL_NAMES.has("interrupt_agent"), false, "interrupt_agent harus khusus Lead Agent");
  assert.equal(SUBAGENT_ALLOWED_TOOL_NAMES.has("wait_agent"), false, "wait_agent harus khusus Lead Agent");

  const delDef = TOOL_DEFINITIONS.find((t) => t.function?.name === "delegate_task");
  assert.ok(delDef.function.parameters.properties.background, "delegate_task harus mendukung background");
  const parDef = TOOL_DEFINITIONS.find((t) => t.function?.name === "delegate_parallel_tasks");
  assert.ok(parDef.function.parameters.properties.background, "delegate_parallel_tasks harus mendukung background");

  const prevEnv = process.env.MAX_ACTIVE_SUBAGENTS;
  delete process.env.MAX_ACTIVE_SUBAGENTS;
  assert.equal(getMaxActiveSubagents(), 8);
  process.env.MAX_ACTIVE_SUBAGENTS = "0";
  assert.equal(getMaxActiveSubagents(), Infinity);
  if (prevEnv === undefined) delete process.env.MAX_ACTIVE_SUBAGENTS;
  else process.env.MAX_ACTIVE_SUBAGENTS = prevEnv;

  // Uji 6 subagent berjalan paralel bersamaan (membuktikan tidak lagi dibatasi 4!)
  const sid = `test_dsh_6par_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);
  try {
    let peakConcurrent = 0;
    let currentConcurrent = 0;
    const fakeClient = {
      chat: {
        completions: {
          create: async () => {
            currentConcurrent++;
            if (currentConcurrent > peakConcurrent) peakConcurrent = currentConcurrent;
            await new Promise((r) => setTimeout(r, 35));
            currentConcurrent--;
            return { choices: [{ message: { role: "assistant", content: "OK" } }] };
          }
        }
      }
    };

    const tasks = Array.from({ length: 6 }, (_, i) => ({
      role: `worker_${i + 1}`,
      task: `Kerjakan modul ${i + 1}`
    }));

    const results = await runParallelSubagents({
      tasks,
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });

    assert.equal(results.length, 6);
    assert.ok(results.every((r) => r.success), "Semua 6 subagent harus berhasil");
    assert.equal(peakConcurrent, 6, "Ke-6 subagent harus berjalan paralel bersamaan");
  } finally {
    interruptSessionSubagents(sid, "cleanup test");
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("DeepSeek Harness dsh-subagent: MAX_ACTIVE_SUBAGENTS menolak dengan ACTIVATION_LIMIT_REACHED & membebaskan slot saat selesai", async () => {
  const sid = `test_dsh_cap_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  const prevEnv = process.env.MAX_ACTIVE_SUBAGENTS;
  process.env.MAX_ACTIVE_SUBAGENTS = "2";
  clearSwarmBoard(sid);

  try {
    const resolvers = [];
    const fakeClient = {
      chat: {
        completions: {
          create: () =>
            new Promise((resolve) => {
              resolvers.push(() => resolve({ choices: [{ message: { role: "assistant", content: "Selesai." } }] }));
            })
        }
      }
    };

    const a1 = spawnBackgroundSubagent({
      role: "coder",
      task: "Tugas 1",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });
    const a2 = spawnBackgroundSubagent({
      role: "tester",
      task: "Tugas 2",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });
    const a3 = spawnBackgroundSubagent({
      role: "reviewer",
      task: "Tugas 3 (harus ditolak)",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });

    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(a3.ok, false);
    assert.equal(a3.code, "ACTIVATION_LIMIT_REACHED");
    assert.equal(countActiveSubagents(sid), 2);

    // Selesaikan a1, lalu tunggu via wait_agent(mode: "any")
    while (resolvers.length < 2) await new Promise((r) => setTimeout(r, 10));
    resolvers[0]();

    const waitAny = await waitForSubagents(sid, { mode: "any", timeoutSeconds: 5 });
    assert.equal(waitAny.completed.length, 1);
    assert.equal(waitAny.stillRunning.length, 1);
    assert.equal(countActiveSubagents(sid), 1);

    // Sekarang slot kosong 1 -> a3 harus bisa diluncurkan!
    const a3Retry = spawnBackgroundSubagent({
      role: "reviewer",
      task: "Tugas 3 (sekarang lolos)",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });
    assert.equal(a3Retry.ok, true);

    while (resolvers.length < 3) await new Promise((r) => setTimeout(r, 10));
    resolvers[1]();
    resolvers[2]();

    const waitAll = await waitForSubagents(sid, { mode: "all", timeoutSeconds: 5 });
    assert.equal(waitAll.stillRunning.length, 0);
    assert.equal(countActiveSubagents(sid), 0);
  } finally {
    interruptSessionSubagents(sid, "cleanup test");
    if (prevEnv === undefined) delete process.env.MAX_ACTIVE_SUBAGENTS;
    else process.env.MAX_ACTIVE_SUBAGENTS = prevEnv;
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("DeepSeek Harness dsh-subagent: send_message mid-turn (<direct-message>) & auto-wake subagent idle via executeTool", async () => {
  const sid = `test_dsh_dm_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    let round = 0;
    let sawLiveDirectMsg = false;
    let sawWakeMsg = false;
    let releaseRound1Tool = null;

    const fakeClient = {
      chat: {
        completions: {
          create: async (params) => {
            round++;
            const fullText = params.messages.map((m) => String(m.content || "")).join("\n");
            if (fullText.includes("<direct-message>") && fullText.includes("Pakai port 9090 ya")) {
              sawLiveDirectMsg = true;
            }
            if (fullText.includes("Tambahkan endpoint /healthz")) {
              sawWakeMsg = true;
            }

            if (round === 1) {
              return {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_dm_1",
                          type: "function",
                          function: { name: "swarm_read", arguments: "{}" }
                        }
                      ]
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return { choices: [{ message: { role: "assistant", content: "Siap, pakai port 9090!" } }] };
            }
            return { choices: [{ message: { role: "assistant", content: "Endpoint /healthz ditambahkan!" } }] };
          }
        }
      }
    };

    const customExec = async (name) => {
      if (name === "swarm_read") {
        await new Promise((r) => {
          releaseRound1Tool = r;
        });
        return "OK";
      }
      return "OK";
    };

    const bg = spawnBackgroundSubagent({
      role: "backend",
      task: "Buat server HTTP",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: customExec,
      allToolDefinitions: TOOL_DEFINITIONS
    });
    assert.equal(bg.ok, true);

    // Tunggu sampai subagent sedang menjalankan tool ronde 1
    while (!releaseRound1Tool) await new Promise((r) => setTimeout(r, 10));

    // Periksa list_agents lewat executeTool
    const listOut = await executeTool("list_agents", {}, { sessionId: sid });
    assert.match(listOut, new RegExp(bg.agentId));
    assert.match(listOut, /running/);

    // Kirim direct message saat sedang berjalan (mid-turn steering)
    const dmOut = await executeTool(
      "send_message",
      { agent_id: bg.agentId, message: "Pakai port 9090 ya" },
      { sessionId: sid }
    );
    assert.match(dmOut, /inbox langsung/i);

    releaseRound1Tool();
    const wait1 = await waitForSubagents(sid, { agentIds: [bg.agentId], mode: "all", timeoutSeconds: 5 });
    assert.equal(wait1.completed.length, 1);
    assert.equal(sawLiveDirectMsg, true, "Subagent harus menerima <direct-message> di ronde ke-2");

    // Sekarang subagent sudah selesai/idle -> kirim send_message lagi harus membangunkannya di background!
    const wakeRes = sendMessageToSubagent(sid, {
      agentId: bg.agentId,
      message: "Tambahkan endpoint /healthz",
      wakeIfIdle: true
    });
    assert.equal(wakeRes.ok, true);
    assert.equal(wakeRes.mode, "woken_in_background");

    const wait2 = await executeTool("wait_agent", { agent_ids: [bg.agentId], mode: "all", timeout_seconds: 5 }, { sessionId: sid });
    assert.match(wait2, /\/healthz ditambahkan/);
    assert.equal(sawWakeMsg, true, "Subagent idle yang dibangunkan harus menerima pesan lanjutan");
  } finally {
    interruptSessionSubagents(sid, "cleanup test");
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("DeepSeek Harness dsh-subagent: interrupt_agent menghentikan 1 target selektif tanpa mengganggu saudara paralel", async () => {
  const sid = `test_dsh_int_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    let finishSibling = null;
    const fakeClient = {
      chat: {
        completions: {
          create: (params, reqOpts) =>
            new Promise((resolve, reject) => {
              const sys = params.messages[0]?.content || "";
              const isTarget = sys.includes("TARGET_STOP");
              if (reqOpts?.signal) {
                reqOpts.signal.addEventListener("abort", () => reject(new Error("Aborted by signal")), { once: true });
              }
              if (!isTarget) {
                finishSibling = () => resolve({ choices: [{ message: { role: "assistant", content: "Saudara tetap aman & selesai!" } }] });
              }
            })
        }
      }
    };

    const target = spawnBackgroundSubagent({
      role: "target_stop",
      task: "Kerja lama yang akan dihentikan",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });
    const sibling = spawnBackgroundSubagent({
      role: "sibling_keep",
      task: "Kerja penting yang harus lanjut",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: async () => "OK",
      allToolDefinitions: TOOL_DEFINITIONS
    });

    while (!finishSibling) await new Promise((r) => setTimeout(r, 10));
    assert.equal(countActiveSubagents(sid), 2);

    // Interrupt hanya target
    const intRes = interruptSubagent(sid, target.agentId, "ganti strategi");
    assert.equal(intRes.ok, true);
    assert.equal(intRes.activeCount, 1, "Slot target harus langsung bebas sementara saudara tetap 1 aktif");

    await target.handle.promise;
    const snapMid = listLiveSubagents(sid);
    const targetInfo = snapMid.agents.find((a) => a.agentId === target.agentId);
    const siblingInfo = snapMid.agents.find((a) => a.agentId === sibling.agentId);
    assert.equal(targetInfo.status, "interrupted");
    assert.equal(siblingInfo.status, "running");

    // Selesaikan saudara
    finishSibling();
    const waitSib = await waitForSubagents(sid, { agentIds: [sibling.agentId], mode: "all", timeoutSeconds: 5 });
    assert.equal(waitSib.completed.length, 1);
    assert.equal(waitSib.completed[0].status, "done");
    assert.match(waitSib.completed[0].result.report, /Saudara tetap aman/);
  } finally {
    interruptSessionSubagents(sid, "cleanup test");
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Subagent Rolling Parallel Scheduler: 3 write ke path berbeda berjalan paralel serentak di dalam subagent", async () => {
  const sid = `test_sub_parwrite_${process.pid}`;
  const wsDir = path.join(WORKSPACE_BASE, sid);
  clearSwarmBoard(sid);

  try {
    let round = 0;
    const fakeClient = {
      chat: {
        completions: {
          create: async () => {
            round++;
            if (round === 1) {
              return {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        { id: "w1", type: "function", function: { name: "write", arguments: JSON.stringify({ file_path: "/workspace/work/bot.js", content: "a" }) } },
                        { id: "w2", type: "function", function: { name: "write", arguments: JSON.stringify({ file_path: "/workspace/work/commands.js", content: "b" }) } },
                        { id: "w3", type: "function", function: { name: "write", arguments: JSON.stringify({ file_path: "/workspace/work/handlers.js", content: "c" }) } }
                      ]
                    }
                  }
                ]
              };
            }
            return { choices: [{ message: { role: "assistant", content: "3 file selesai ditulis paralel." } }] };
          }
        }
      }
    };

    let active = 0;
    let peak = 0;
    const fakeExec = async (_name, args) => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return `ok:${args.file_path}`;
    };

    const res = await runSubagent({
      role: "coder",
      task: "Buat 3 file bot Telegram sekaligus",
      sessionId: sid,
      client: fakeClient,
      model: "test-model",
      executeTool: fakeExec,
      allToolDefinitions: TOOL_DEFINITIONS
    });

    assert.equal(res.success, true);
    assert.equal(peak, 3, `Ke-3 write file berbeda di subagent harus jalan paralel (peak=${peak})`);
  } finally {
    interruptSessionSubagents(sid, "cleanup test");
    clearSwarmBoard(sid);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
