const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  DSH_PRODUCT,
  DSH_VERSION,
  DSH_URL,
  MESSAGES_FILES_BETA,
  MESSAGES_TOOL_CHANGES_BETA,
  createDshClient,
  dshUserAgent,
  encodeDshProfileToken,
  getOrCreateAnonymousUserId,
  resetAnonymousUserIdCache,
  resolveDshApiMode,
  resolveEndpointUrl,
  buildDshHeaders,
  sanitizeMessagesForDshWire,
  buildDshChatPayload,
  buildDshAnthropicPayload,
  resetRouteVerdicts
} = require("../lib/dshClient");
const hermesCompat = require("../lib/hermesClient");
const { buildMessagesWithSystem } = require("../bot/prompt");

function makeSseResponse(lines, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of lines) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream" }
  });
}

function makeJsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders }
  });
}

test("DSH headers: identik dengan DeepSeek Harness tanpa SDK fingerprint maupun identitas Hermes", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-dsh-id-"));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpHome;
  resetAnonymousUserIdCache();

  try {
    const uid1 = getOrCreateAnonymousUserId();
    const uid2 = getOrCreateAnonymousUserId();
    assert.equal(uid1, uid2, "Anonymous user id stabil lintas pemanggilan");
    assert.match(uid1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    assert.equal(encodeDshProfileToken("my web"), "dsh-profile/my%20web");
    assert.equal(
      dshUserAgent({ profile: "headless" }),
      `${DSH_PRODUCT}/${DSH_VERSION} (+${DSH_URL}) dsh-profile/headless`
    );

    // 1. Official DeepSeek Messages route (`api.deepseek.com/anthropic`)
    const dsHeaders = buildDshHeaders({
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "sk-ds-test-123",
      model: "deepseek-flash",
      apiMode: "anthropic_messages",
      stream: true,
      sessionId: "sesi_main_42",
      purpose: "compaction",
      sessionType: "subagent",
      parentSessionId: "7368157605"
    });

    assert.equal(dsHeaders["user-agent"], `${DSH_PRODUCT}/${DSH_VERSION} (+${DSH_URL}) dsh-profile/headless`);
    assert.equal(dsHeaders["anthropic-version"], "2023-06-01");
    assert.equal(dsHeaders["x-api-key"], "sk-ds-test-123");
    assert.equal(dsHeaders.authorization, undefined, "Official DeepSeek API key route hanya kirim x-api-key");
    assert.equal(dsHeaders["anthropic-beta"], undefined, "Beta header tidak dikirim bila belum ada file_id/tool_addition");
    assert.equal(dsHeaders["x-deepseek-harness-user-id"], uid1);
    assert.equal(dsHeaders["x-deepseek-harness-session-id"], "sesi_main_42");
    assert.equal(dsHeaders["x-deepseek-harness-compact"], "1");
    assert.equal(dsHeaders["x-deepseek-harness-session-type"], "subagent");
    assert.equal(dsHeaders["x-deepseek-harness-subagent-parent-session-id"], "7368157605");
    assert.equal(dsHeaders.accept, "text/event-stream");

    // 2. Pastikan 0 header Hermes, OpenRouter attribution, atau OpenAI/JS X-Stainless-*
    for (const [k, v] of Object.entries(dsHeaders)) {
      const kl = k.toLowerCase();
      assert.ok(!kl.startsWith("x-stainless"), `Header SDK bocor: ${k}`);
      assert.ok(kl !== "http-referer" && kl !== "x-title", `Header OpenRouter/Hermes bocor: ${k}`);
      assert.ok(!String(v).toLowerCase().includes("hermes"), `Identitas Hermes bocor di ${k}: ${v}`);
      assert.ok(!String(v).includes("OpenAI/JS"), `UA SDK bocor di ${k}: ${v}`);
    }

    // 3. DeepSeek Account route (`x-dsh-auth-token` tanpa Bearer)
    const acctHeaders = buildDshHeaders({
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "dsh_grant_xyz",
      model: "deepseek-flash",
      apiMode: "anthropic_messages",
      provider: "deepseek-account"
    });
    assert.equal(acctHeaders["x-dsh-auth-token"], "dsh_grant_xyz");
    assert.equal(acctHeaders["x-api-key"], undefined);
    assert.ok(acctHeaders["x-client-platform"]);
    assert.equal(acctHeaders["x-client-version"], DSH_VERSION);

    // 4. OpenRouter non-DeepSeek route tetap pakai UA deepseek-harness tanpa HTTP-Referer/X-Title/x-deepseek-harness-*
    const orClaude = buildDshHeaders({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-v1-abc",
      model: "anthropic/claude-sonnet-4.6",
      sessionId: "chat_99"
    });
    assert.equal(orClaude["user-agent"], `${DSH_PRODUCT}/${DSH_VERSION} (+${DSH_URL}) dsh-profile/headless`);
    assert.equal(orClaude["http-referer"], undefined);
    assert.equal(orClaude["x-title"], undefined);
    assert.equal(orClaude["x-deepseek-harness-user-id"], undefined);
    assert.equal(orClaude["x-anthropic-beta"], "fine-grained-tool-streaming-2025-05-14");

    // 5. Codex JWT account header extraction tanpa originator hermes-agent
    const fakePayload = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct_dsh_777",
          chatgpt_data_residency: "us"
        }
      })
    ).toString("base64url");
    const codexJwt = `eyJhbGciOiJIUzI1NiJ9.${fakePayload}.sig`;
    const codexHeaders = buildDshHeaders({
      baseUrl: "https://chatgpt.com/backend-api/codex",
      apiKey: codexJwt,
      apiMode: "codex_responses"
    });
    assert.equal(codexHeaders.originator, undefined);
    assert.equal(codexHeaders["ChatGPT-Account-ID"], "acct_dsh_777");
    assert.equal(codexHeaders["x-openai-internal-codex-residency"], "us");
    assert.equal(codexHeaders["user-agent"], `${DSH_PRODUCT}/${DSH_VERSION} (+${DSH_URL}) dsh-profile/headless`);
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedHome;
    resetAnonymousUserIdCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("resolveDshApiMode & resolveEndpointUrl: DeepSeek Messages, Anthropic Messages, Responses, & Chat Completions", () => {
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.deepseek.com/anthropic" }), "anthropic_messages");
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.deepseek.com/anthropic/v1" }), "anthropic_messages");
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.anthropic.com" }), "anthropic_messages");
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.minimaxi.com/anthropic" }), "anthropic_messages");
  assert.equal(resolveDshApiMode({ baseUrl: "https://router.clouvia.id/v1" }), "chat_completions");
  assert.equal(resolveDshApiMode({ baseUrl: "https://chatgpt.com/backend-api/codex" }), "codex_responses");
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.router.com/v1" }), "codex_responses");
  assert.equal(resolveDshApiMode({ baseUrl: "https://api.xingchiapi.com/v1", model: "gpt-6.1-sol" }), "codex_responses");
  assert.equal(resolveDshApiMode({ baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-5.4" }), "chat_completions");
  assert.equal(resolveDshApiMode({ baseUrl: "https://router.clouvia.id/v1", apiMode: "codex_responses" }), "codex_responses");

  assert.equal(
    resolveEndpointUrl("https://api.deepseek.com/anthropic", "anthropic_messages"),
    "https://api.deepseek.com/anthropic/v1/messages"
  );
  assert.equal(
    resolveEndpointUrl("https://api.deepseek.com/anthropic/v1", "anthropic_messages"),
    "https://api.deepseek.com/anthropic/v1/messages"
  );
  assert.equal(
    resolveEndpointUrl("https://router.clouvia.id/v1", "chat_completions"),
    "https://router.clouvia.id/v1/chat/completions"
  );
  assert.equal(
    resolveEndpointUrl("https://api.xingchiapi.com/v1", "codex_responses"),
    "https://api.xingchiapi.com/v1/responses"
  );
});

test("buildDshAnthropicPayload: paritas penuh DeepSeek Harness Messages (thinking, output_config, signature replay, system string, in-history, tool_result order)", () => {
  const payload = buildDshAnthropicPayload(
    {
      model: "deepseek-flash",
      stream: true,
      temperature: 0.7,
      stop: ["</done>"],
      messages: [
        { role: "system", content: "System inti statis." },
        { role: "user", content: "Cek isi direktori" },
        {
          role: "assistant",
          content: "Saya periksa dulu.",
          reasoning_content: "Perlu panggil file_list.",
          reasoning_signature: "sig_ds_abc123",
          tool_calls: [
            { id: "toolu_01", type: "function", function: { name: "file_list", arguments: '{"path":"."}' } },
            { id: "toolu_02", type: "function", function: { name: "bad_json_hist", arguments: "{broken" } }
          ]
        },
        { role: "user", content: "Catatan tambahan" },
        { role: "tool", tool_call_id: "toolu_01", content: "README.md" },
        { role: "tool", tool_call_id: "toolu_02", content: "", is_error: true },
        { role: "system", content: "Update instruksi tengah percakapan." },
        {
          role: "developer",
          content: [{ type: "tool_addition", toolName: "extra_tool" }]
        }
      ],
      tools: [
        { type: "function", function: { name: "file_list", description: "List", parameters: { type: "object" } } },
        {
          type: "function",
          defer_loading: true,
          function: { name: "extra_tool", description: "Deferred", parameters: { type: "object" } }
        }
      ]
    },
    {
      baseUrl: "https://api.deepseek.com/anthropic",
      reasoningEffort: "auto",
      systemPromptUpdate: "in-history"
    }
  );

  assert.equal(payload.model, "deepseek-flash");
  assert.equal(payload.max_tokens, 256_000);
  assert.equal(payload.system, "System inti statis.", "DeepSeek Messages memakai system string tunggal");
  assert.deepEqual(payload.thinking, { type: "enabled" });
  assert.deepEqual(payload.output_config, { effort: "high" });
  assert.equal(payload.temperature, 0.7);
  assert.deepEqual(payload.stop_sequences, ["</done>"]);
  assert.equal(payload.tools[1].defer_loading, true);
  assert.equal(payload.dsh_plugin_packages?.version, 1);

  // Assistant replay: thinking + signature -> text -> tool_use (argumen rusak jadi {})
  const assistantTurn = payload.messages[1];
  assert.equal(assistantTurn.role, "assistant");
  assert.deepEqual(assistantTurn.content[0], {
    type: "thinking",
    thinking: "Perlu panggil file_list.",
    signature: "sig_ds_abc123"
  });
  assert.deepEqual(assistantTurn.content[1], { type: "text", text: "Saya periksa dulu." });
  assert.deepEqual(assistantTurn.content[2], { type: "tool_use", id: "toolu_01", name: "file_list", input: { path: "." } });
  assert.deepEqual(assistantTurn.content[3], { type: "tool_use", id: "toolu_02", name: "bad_json_hist", input: {} });

  // User turn: tool_result wajib di depan teks biasa, empty tool_result tetap dipertahankan
  const userToolTurn = payload.messages[2];
  assert.equal(userToolTurn.role, "user");
  assert.equal(userToolTurn.content[0].type, "tool_result");
  assert.equal(userToolTurn.content[0].tool_use_id, "toolu_01");
  assert.equal(userToolTurn.content[1].type, "tool_result");
  assert.equal(userToolTurn.content[1].tool_use_id, "toolu_02");
  assert.equal(userToolTurn.content[1].is_error, true);
  assert.deepEqual(userToolTurn.content[1].content, []);
  assert.equal(userToolTurn.content[2].type, "text");

  // In-history system update + developer tool_addition tepat setelah user/tool turn
  assert.deepEqual(payload.messages[3], {
    role: "system",
    content: [{ type: "text", text: "Update instruksi tengah percakapan." }]
  });
  assert.deepEqual(payload.messages[4], {
    role: "system",
    content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "extra_tool" } }]
  });

  // Reasoning off -> thinking.type: "disabled" tanpa output_config
  const offPayload = buildDshAnthropicPayload(
    { model: "deepseek-flash", messages: [{ role: "user", content: "Halo" }], stream: true },
    { baseUrl: "https://api.deepseek.com/anthropic", reasoningEffort: "none" }
  );
  assert.deepEqual(offPayload.thinking, { type: "disabled" });
  assert.equal(offPayload.output_config, undefined);
});

test("DshClient DeepSeek Messages SSE: tangkap signature_delta, anthropic-beta dinamis, auto-downgrade output_config, & refusal error", async () => {
  resetRouteVerdicts();
  const captured = [];

  const client = createDshClient({
    apiKey: "sk-ds-live",
    baseURL: "https://api.deepseek.com/anthropic",
    fetchImpl: async (url, init) => {
      captured.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (captured.length === 1) {
        return makeJsonResponse({ error: { message: "Unknown field: output_config" } }, 400);
      }
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"deepseek-flash","usage":{"input_tokens":100,"cache_read_input_tokens":500}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Menganalisis"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_1"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"_part_2"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_99","name":"file_read","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.js\\"}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":33}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]);
    }
  });

  const stream = await client.chat.completions.create(
    {
      model: "deepseek-flash",
      messages: [
        { role: "system", content: "Sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "Lihat gambar ini" },
            { type: "image_file", file_id: "file_img_01" }
          ]
        },
        {
          role: "developer",
          content: [{ type: "tool_addition", toolName: "file_read" }]
        }
      ],
      tools: [{ type: "function", function: { name: "file_read", description: "Read", parameters: { type: "object" } } }],
      stream: true
    },
    { sessionId: "sesi_ds_1" }
  );

  let think = "";
  let sig = "";
  let usage = null;
  const tools = {};
  for await (const ch of stream) {
    if (ch.usage) usage = ch.usage;
    const d = ch.choices?.[0]?.delta || {};
    if (d.reasoning_content) think += d.reasoning_content;
    if (d.reasoning_signature) sig += d.reasoning_signature;
    for (const tc of d.tool_calls || []) {
      if (!tools[tc.index]) tools[tc.index] = { id: "", name: "", args: "" };
      if (tc.id) tools[tc.index].id = tc.id;
      if (tc.function?.name) tools[tc.index].name += tc.function.name;
      if (tc.function?.arguments) tools[tc.index].args += tc.function.arguments;
    }
  }

  assert.equal(captured.length, 2, "Otomatis retry tanpa output_config saat endpoint menolak output_config");
  assert.equal(captured[0].url, "https://api.deepseek.com/anthropic/v1/messages");
  assert.deepEqual(captured[0].body.output_config, { effort: "high" });
  assert.equal(captured[1].body.output_config, undefined);
  assert.deepEqual(captured[1].body.thinking, { type: "enabled" }, "thinking tetap dipertahankan");
  assert.equal(captured[1].headers["anthropic-beta"], `${MESSAGES_FILES_BETA},${MESSAGES_TOOL_CHANGES_BETA}`);
  assert.equal(think, "Menganalisis");
  assert.equal(sig, "sig_part_1_part_2");
  assert.equal(tools[0].id, "toolu_99");
  assert.equal(tools[0].name, "file_read");
  assert.equal(tools[0].args, '{"path":"a.js"}');
  assert.equal(usage.prompt_tokens, 600);
  assert.equal(usage.completion_tokens, 33);

  // Refusal stop_reason tetap melaporkan usage lalu melempar CONTENT_REFUSED
  const refusalClient = createDshClient({
    apiKey: "sk-ds-live",
    baseURL: "https://api.deepseek.com/anthropic",
    fetchImpl: async () =>
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"deepseek-flash","usage":{"input_tokens":10}}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal","stop_details":{"explanation":"blocked image"}},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ])
  });

  const refusalStream = await refusalClient.chat.completions.create({
    model: "deepseek-flash",
    messages: [{ role: "user", content: "uji refusal" }],
    stream: true
  });
  let sawRefusalUsage = false;
  await assert.rejects(
    async () => {
      for await (const ch of refusalStream) {
        if (ch.usage) sawRefusalUsage = true;
      }
    },
    (err) => err.code === "CONTENT_REFUSED" && /blocked image/.test(err.message)
  );
  assert.equal(sawRefusalUsage, true);
});

test("buildMessagesWithSystem & sanitizeMessagesForDshWire: 1 system message tunggal, DeepSeek reasoning pad, & Mistral 9-char ID", () => {
  const built = buildMessagesWithSystem(
    [
      { role: "system", content: "[Konteks Memori Percakapan Sebelumnya]:\nUser suka Python." },
      { role: "user", content: "Buatkan fungsi tambah" }
    ],
    null
  );
  const sysCount = built.filter((m) => m.role === "system").length;
  assert.equal(sysCount, 1, "Hanya boleh ada tepat 1 pesan system di indeks 0");
  assert.equal(built[0].role, "system");
  assert.equal(built[1].role, "user");
  assert.match(built[1].content, /<memory-context>/);

  const dsSanitized = sanitizeMessagesForDshWire(
    [
      { role: "system", content: "Sys" },
      { role: "user", content: "Cek file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_long_id_12345", type: "function", function: { name: "file_read", arguments: '{ "a" : 1 }' } }]
      },
      { role: "tool", name: "file_read", tool_call_id: "call_long_id_12345", content: "isi file" }
    ],
    { model: "deepseek-v4.1-flash", baseUrl: "https://router.clouvia.id/v1" }
  );
  assert.equal(dsSanitized[2].reasoning_content, " ");
  assert.equal(dsSanitized[2].tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(dsSanitized[3].name, undefined);

  const mistralSanitized = sanitizeMessagesForDshWire(
    [
      { role: "user", content: "Halo" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_abcdef1234567890", type: "function", function: { name: "run_command", arguments: "{}" } }]
      },
      { role: "tool", tool_call_id: "call_abcdef1234567890", content: "ok" }
    ],
    { model: "mistralai/codestral-latest", baseUrl: "https://openrouter.ai/api/v1" }
  );
  const mappedId = mistralSanitized[1].tool_calls[0].id;
  assert.match(mappedId, /^[A-Za-z0-9]{9}$/);
  assert.equal(mistralSanitized[2].tool_call_id, mappedId);
});

test("buildDshChatPayload & streaming Chat Completions + auto-fallback stream_options", async () => {
  resetRouteVerdicts();
  const payload = buildDshChatPayload(
    {
      model: "anthropic/claude-sonnet-4.6",
      messages: [
        { role: "system", content: "System statis" },
        { role: "user", content: "Halo Claude" }
      ],
      tools: [{ type: "function", function: { name: "file_list", description: "List", parameters: { type: "object" } } }],
      tool_choice: "auto",
      stream: true
    },
    { baseUrl: "https://openrouter.ai/api/v1", sessionId: "sesi_77" }
  );

  assert.equal(payload.tool_choice, undefined);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.session_id, "sesi_77");
  assert.ok(Array.isArray(payload.messages[0].content));
  assert.deepEqual(payload.messages[0].content[0].cache_control, { type: "ephemeral" });

  const capturedCalls = [];
  const client = createDshClient({
    apiKey: "clv_live_test",
    baseURL: "https://strict-gateway.example.com/v1",
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      capturedCalls.push({ url, headers: init.headers, body });
      if (capturedCalls.length === 1) {
        return makeJsonResponse({ error: { message: "Extra inputs are not permitted: stream_options" } }, 422);
      }
      return makeSseResponse([
        'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Mari berpikir..."},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"content":"Halo dari DSH!"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    }
  });

  const stream = await client.chat.completions.create(
    {
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "Tes" }],
      stream: true
    },
    { sessionId: "chat_1" }
  );

  let text = "";
  let reasoning = "";
  for await (const chunk of stream) {
    const d = chunk.choices?.[0]?.delta || {};
    if (d.content) text += d.content;
    if (d.reasoning_content) reasoning += d.reasoning_content;
  }

  assert.equal(capturedCalls.length, 2);
  assert.deepEqual(capturedCalls[0].body.stream_options, { include_usage: true });
  assert.equal(capturedCalls[1].body.stream_options, undefined);
  assert.equal(capturedCalls[1].headers["user-agent"], dshUserAgent());
  assert.equal(reasoning, "Mari berpikir...");
  assert.equal(text, "Halo dari DSH!");
});

test("DshClient Codex Responses parity: auto-failover chat_completions_disabled, synthetic keepalive filter, & fake SSE JSON", async () => {
  resetRouteVerdicts();
  const calls = [];
  const client = createDshClient({
    apiKey: "sk_relay_test",
    baseURL: "https://relay-responses-only.example.com/v1",
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      if (url.endsWith("/chat/completions")) {
        return makeJsonResponse(
          {
            error: {
              code: "chat_completions_disabled",
              message: "本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API）"
            }
          },
          400
        );
      }
      return makeSseResponse([
        ": keepalive\n\n",
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_ft_123","delta":" "}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_01","call_id":"call_weather_1","type":"function_call","name":"get_weather","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_01","output_index":0,"delta":"{\\"city\\":\\"Jakarta\\"}"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"model":"custom-model","usage":{"input_tokens":50,"output_tokens":15}}}\n\n'
      ]);
    }
  });

  const stream = await client.chat.completions.create({
    model: "custom-model",
    messages: [{ role: "user", content: "Cek cuaca Jakarta" }],
    tools: [{ type: "function", function: { name: "get_weather", description: "Cuaca", parameters: { type: "object" } } }],
    stream: true
  });

  let text = "";
  const tcs = {};
  for await (const chunk of stream) {
    const d = chunk.choices?.[0]?.delta || {};
    if (d.content) text += d.content;
    for (const tc of d.tool_calls || []) {
      if (!tcs[tc.index]) tcs[tc.index] = { id: "", name: "", args: "" };
      if (tc.id) tcs[tc.index].id = tc.id;
      if (tc.function?.name) tcs[tc.index].name += tc.function.name;
      if (tc.function?.arguments) tcs[tc.index].args += tc.function.arguments;
    }
  }

  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith("/chat/completions"));
  assert.ok(calls[1].url.endsWith("/responses"));
  assert.deepEqual(calls[1].body.reasoning, { effort: "medium", summary: "auto" });
  assert.match(calls[1].body.prompt_cache_key, /^pck_[0-9a-f]{24}$/);
  assert.equal(text, "");
  assert.equal(tcs[0].id, "call_weather_1");
  assert.equal(tcs[0].name, "get_weather");
  assert.equal(tcs[0].args, '{"city":"Jakarta"}');

  // Non-stream dengan header palsu `text/event-stream` tetapi isi JSON `object: "response"`
  const fakeCtClient = createDshClient({
    apiKey: "sk_xingchi_test",
    baseURL: "https://api.xingchiapi.com/v1",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "resp_nonstream_1",
          object: "response",
          model: "gpt-6.1-sol",
          output: [
            { id: "msg_ft_keepalive", type: "message", role: "assistant", content: [{ type: "output_text", text: " " }] },
            {
              id: "msg_real",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: "Ringkasan berhasil diproses." }]
            }
          ],
          usage: { input_tokens: 25, output_tokens: 7 }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
  });

  const nonStreamRes = await fakeCtClient.chat.completions.create({
    model: "gpt-6.1-sol",
    messages: [{ role: "user", content: "Ringkas ini" }],
    stream: false
  });
  assert.equal(nonStreamRes.choices[0].message.content, "Ringkasan berhasil diproses.");
});

test("DshClient mendeteksi Router Timeout Shim (HTTP 200 palsu) sebagai error 504", async () => {
  let n = 0;
  const client = createDshClient({
    apiKey: "clv_live_shim",
    baseURL: "https://router.clouvia.id/v1",
    fetchImpl: async () => {
      n++;
      return makeJsonResponse({
        choices: [{ message: { role: "assistant", content: "Connect timeout, please try again later." } }],
        usage: { prompt_tokens: 10, completion_tokens: 0 }
      });
    }
  });

  await assert.rejects(
    () => client.chat.completions.create({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "Hi" }] }),
    (err) => err.status === 504 && /Router upstream timeout shim/.test(err.message)
  );
  assert.equal(n, 1);
});

test("Shim kompatibilitas lib/hermesClient.js meneruskan sepenuhnya ke lib/dshClient.js tanpa identitas Hermes", () => {
  assert.equal(hermesCompat.createHermesClient, createDshClient);
  assert.equal(hermesCompat.resolveHermesApiMode, resolveDshApiMode);
  assert.equal(hermesCompat.buildHermesHeaders, buildDshHeaders);
  assert.equal(hermesCompat.hermesUserAgent(), dshUserAgent());
  assert.ok(!hermesCompat.hermesUserAgent().toLowerCase().includes("hermes"));
});

test("Telegram Bot Mode parity: direktif MEDIA:/workspace/..., [[audio_as_voice]], dan kuota claimTelegramAiAction", () => {
  const { cleanFileTags } = require("../bot/text");
  const { claimTelegramAiAction } = require("../bot/send");

  const raw =
    "Berikut grafik dan narasinya:\nMEDIA:/workspace/artifacts/chart.png\n[[audio_as_voice]]\nMEDIA:/workspace/artifacts/voice.ogg\nSemoga membantu!";
  const cleaned = cleanFileTags(raw);
  assert.ok(!cleaned.includes("MEDIA:"));
  assert.ok(!cleaned.includes("[[audio_as_voice]]"));
  assert.match(cleaned, /Berikut grafik dan narasinya/);
  assert.match(cleaned, /Semoga membantu!/);

  const peerId = `peer_budget_${Date.now()}`;
  let allowed = 0;
  for (let i = 0; i < 25; i++) {
    if (claimTelegramAiAction(peerId)) allowed++;
  }
  assert.equal(allowed, 20);
});
