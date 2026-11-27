const test = require("node:test");
const assert = require("node:assert/strict");

const {
  HERMES_VERSION,
  HERMES_REFERER,
  HERMES_TITLE,
  createHermesClient,
  resolveHermesApiMode,
  buildHermesHeaders,
  sanitizeMessagesForHermesWire,
  buildHermesChatPayload,
  resetRouteVerdicts
} = require("../lib/hermesClient");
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

test("Hermes headers: identik dengan Hermes Agent tanpa OpenAI/JS atau X-Stainless-* SDK fingerprint", () => {
  const clouviaHeaders = buildHermesHeaders({
    baseUrl: "https://router.clouvia.id/v1",
    apiKey: "clv_live_123456",
    model: "deepseek-v4.1-flash",
    apiMode: "chat_completions",
    stream: true,
    sessionId: "7368157605"
  });

  assert.equal(clouviaHeaders["User-Agent"], `HermesAgent/${HERMES_VERSION}`);
  assert.equal(clouviaHeaders["HTTP-Referer"], HERMES_REFERER);
  assert.equal(clouviaHeaders["X-Title"], HERMES_TITLE);
  assert.equal(clouviaHeaders.Authorization, "Bearer clv_live_123456");
  assert.equal(clouviaHeaders.Accept, "text/event-stream, application/json");

  // Pastikan 0 header SDK OpenAI/JS / X-Stainless-*
  for (const key of Object.keys(clouviaHeaders)) {
    assert.ok(!key.toLowerCase().startsWith("x-stainless"), `Header SDK bocor: ${key}`);
    assert.ok(!String(clouviaHeaders[key]).includes("OpenAI/JS"), `UA SDK bocor: ${clouviaHeaders[key]}`);
  }

  // OpenRouter + Claude + Grok sticky header
  const orClaude = buildHermesHeaders({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-v1-abc",
    model: "anthropic/claude-sonnet-4.6",
    sessionId: "chat_99"
  });
  assert.equal(orClaude["X-OpenRouter-Categories"], "productivity,cli-agent");
  assert.equal(orClaude["x-anthropic-beta"], "fine-grained-tool-streaming-2025-05-14");

  const orGrok = buildHermesHeaders({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-v1-abc",
    model: "x-ai/grok-4",
    sessionId: "chat_99"
  });
  assert.equal(orGrok["x-grok-conv-id"], "chat_99");

  // OpenCode session header
  const opencodeHeaders = buildHermesHeaders({
    baseUrl: "https://opencode.ai/zen/v1",
    apiKey: "oc_key",
    model: "qwen3-coder",
    sessionId: "sesi_opencode_1"
  });
  assert.equal(opencodeHeaders["x-opencode-session"], "sesi_opencode_1");

  // Codex JWT account header extraction
  const fakePayload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_hermes_777",
        chatgpt_data_residency: "us"
      }
    })
  ).toString("base64url");
  const codexJwt = `eyJhbGciOiJIUzI1NiJ9.${fakePayload}.sig`;
  const codexHeaders = buildHermesHeaders({
    baseUrl: "https://chatgpt.com/backend-api/codex",
    apiKey: codexJwt,
    apiMode: "codex_responses"
  });
  assert.equal(codexHeaders.originator, "hermes-agent");
  assert.equal(codexHeaders["ChatGPT-Account-ID"], "acct_hermes_777");
  assert.equal(codexHeaders["x-openai-internal-codex-residency"], "us");
});

test("resolveHermesApiMode: auto-detect chat_completions, anthropic_messages, dan codex_responses", () => {
  assert.equal(resolveHermesApiMode({ baseUrl: "https://router.clouvia.id/v1" }), "chat_completions");
  assert.equal(resolveHermesApiMode({ baseUrl: "https://api.anthropic.com" }), "anthropic_messages");
  assert.equal(resolveHermesApiMode({ baseUrl: "https://api.minimaxi.com/anthropic" }), "anthropic_messages");
  assert.equal(
    resolveHermesApiMode({ baseUrl: "https://inference-api.nousresearch.com/v1", model: "anthropic/claude-sonnet-4.6" }),
    "anthropic_messages"
  );
  assert.equal(resolveHermesApiMode({ baseUrl: "https://chatgpt.com/backend-api/codex" }), "codex_responses");
  assert.equal(resolveHermesApiMode({ baseUrl: "https://api.router.com/v1" }), "codex_responses");
  assert.equal(
    resolveHermesApiMode({ baseUrl: "https://api.xingchiapi.com/v1", model: "gpt-6.1-sol" }),
    "codex_responses",
    "Model GPT-6.x / GPT-5.x pada custom endpoint otomatis memakai codex_responses seperti Hermes Agent"
  );
  assert.equal(
    resolveHermesApiMode({ baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-5.4" }),
    "chat_completions",
    "Aggregator OpenRouter tetap memakai chat_completions kecuali diminta eksplisit"
  );
  assert.equal(
    resolveHermesApiMode({ baseUrl: "https://router.clouvia.id/v1", apiMode: "codex_responses" }),
    "codex_responses"
  );
});

test("buildMessagesWithSystem & sanitizeMessagesForHermesWire: 1 system message tunggal, DeepSeek reasoning pad, & Mistral 9-char ID", () => {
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
  assert.match(built[1].content, /User suka Python/);

  // DeepSeek thinking tool-call wajib punya reasoning_content (dipad " " bila kosong)
  const dsSanitized = sanitizeMessagesForHermesWire(
    [
      { role: "system", content: "Sys" },
      { role: "user", content: "Cek file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_long_id_12345", type: "function", function: { name: "file_read", arguments: "{ \"a\" : 1 }" } }]
      },
      { role: "tool", name: "file_read", tool_call_id: "call_long_id_12345", content: "isi file" }
    ],
    { model: "deepseek-v4.1-flash", baseUrl: "https://router.clouvia.id/v1" }
  );
  assert.equal(dsSanitized[2].reasoning_content, " ");
  assert.equal(dsSanitized[2].tool_calls[0].function.arguments, '{"a":1}', "JSON argumen dikanonikalisasi");
  assert.equal(dsSanitized[3].name, undefined, "name pada role:tool dihapus sesuai skema ketat");

  // Mistral wajib memakai tool_call_id alfanumerik 9 karakter yang konsisten
  const mistralSanitized = sanitizeMessagesForHermesWire(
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

test("buildHermesChatPayload: tanpa tool_choice 'auto', injeksi stream_options & Claude cache_control", () => {
  const payload = buildHermesChatPayload(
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

  assert.equal(payload.tool_choice, undefined, "tool_choice: 'auto' tidak dikirim");
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.session_id, "sesi_77");
  assert.ok(Array.isArray(payload.messages[0].content), "System message Claude diberi cache_control");
  assert.deepEqual(payload.messages[0].content[0].cache_control, { type: "ephemeral" });
});

test("HermesClient streaming Chat Completions + auto-fallback saat endpoint menolak stream_options", async () => {
  resetRouteVerdicts();
  const capturedCalls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    capturedCalls.push({ url, headers: init.headers, body });
    if (capturedCalls.length === 1) {
      return makeJsonResponse(
        { error: { message: "Extra inputs are not permitted: stream_options" } },
        422
      );
    }
    return makeSseResponse([
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Mari berpikir..."},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"Halo dari Hermes!"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n"
    ]);
  };

  const client = createHermesClient({
    apiKey: "clv_live_test",
    baseURL: "https://strict-gateway.example.com/v1",
    fetchImpl: fakeFetch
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

  assert.equal(capturedCalls.length, 2, "Otomatis retry sekali tanpa stream_options");
  assert.deepEqual(capturedCalls[0].body.stream_options, { include_usage: true });
  assert.equal(capturedCalls[1].body.stream_options, undefined);
  assert.equal(capturedCalls[1].headers["User-Agent"], `HermesAgent/${HERMES_VERSION}`);
  assert.equal(reasoning, "Mari berpikir...");
  assert.equal(text, "Halo dari Hermes!");
});

test("HermesClient mendukung protokol native anthropic_messages & codex_responses secara transparan", async () => {
  resetRouteVerdicts();

  // 1. Anthropic Messages SSE -> OpenAI chunk stream
  const anthropicCalls = [];
  const anthropicClient = createHermesClient({
    apiKey: "clv_live_anth",
    baseURL: "https://router.clouvia.id/anthropic",
    fetchImpl: async (url, init) => {
      anthropicCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Cek workspace"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_01","name":"file_list","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\".\\"}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":20,"output_tokens":10}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]);
    }
  });

  const anthStream = await anthropicClient.chat.completions.create({
    model: "anthropic/claude-sonnet-4.6",
    messages: [
      { role: "system", content: "Kamu asisten." },
      { role: "user", content: "Lihat isi folder" }
    ],
    tools: [{ type: "function", function: { name: "file_list", description: "List", parameters: { type: "object" } } }],
    stream: true
  });

  let anthThink = "";
  const anthTools = {};
  for await (const ch of anthStream) {
    const d = ch.choices?.[0]?.delta || {};
    if (d.reasoning_content) anthThink += d.reasoning_content;
    for (const tc of d.tool_calls || []) {
      if (!anthTools[tc.index]) anthTools[tc.index] = { id: "", name: "", args: "" };
      if (tc.id) anthTools[tc.index].id = tc.id;
      if (tc.function?.name) anthTools[tc.index].name += tc.function.name;
      if (tc.function?.arguments) anthTools[tc.index].args += tc.function.arguments;
    }
  }

  assert.equal(anthropicCalls[0].url, "https://router.clouvia.id/anthropic/v1/messages");
  assert.equal(anthropicCalls[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(anthThink, "Cek workspace");
  assert.equal(anthTools[0].id, "toolu_01");
  assert.equal(anthTools[0].name, "file_list");
  assert.equal(anthTools[0].args, '{"path":"."}');

  // 2. Codex Responses JSON -> OpenAI completion object
  const codexCalls = [];
  const codexClient = createHermesClient({
    apiKey: "rk_live_123",
    baseURL: "https://api.router.com/v1",
    fetchImpl: async (url, init) => {
      codexCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return makeJsonResponse({
        id: "resp_99",
        model: "gpt-5.4",
        output: [
          { type: "reasoning", summary: [{ text: "Menyusun jawaban" }] },
          { type: "message", content: [{ type: "output_text", text: "Berhasil via Responses API!" }] }
        ],
        usage: { input_tokens: 12, output_tokens: 6 }
      });
    }
  });

  const codexRes = await codexClient.chat.completions.create({
    model: "gpt-5.4",
    messages: [
      { role: "system", content: "Instruksi sistem" },
      { role: "user", content: "Halo" }
    ],
    stream: false
  });

  assert.equal(codexCalls[0].url, "https://api.router.com/v1/responses");
  assert.equal(codexCalls[0].body.instructions, "Instruksi sistem");
  assert.equal(codexRes.choices[0].message.content, "Berhasil via Responses API!");
  assert.equal(codexRes.choices[0].message.reasoning_content, "Menyusun jawaban");
});

test("HermesClient mendeteksi Router Timeout Shim (HTTP 200 palsu) sebagai error 504 yang bisa di-retry", async () => {
  let n = 0;
  const client = createHermesClient({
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

test("Hermes Telegram Bot Mode parity: direktif MEDIA:/workspace/..., [[audio_as_voice]], dan kuota claimTelegramAiAction", () => {
  const { cleanFileTags } = require("../bot/text");
  const { claimTelegramAiAction } = require("../bot/send");

  const raw = "Berikut grafik dan narasinya:\nMEDIA:/workspace/artifacts/chart.png\n[[audio_as_voice]]\nMEDIA:/workspace/artifacts/voice.ogg\nSemoga membantu!";
  const cleaned = cleanFileTags(raw);
  assert.ok(!cleaned.includes("MEDIA:"), "Direktif MEDIA: dibersihkan dari teks balasan");
  assert.ok(!cleaned.includes("[[audio_as_voice]]"), "Direktif [[audio_as_voice]] dibersihkan dari teks balasan");
  assert.match(cleaned, /Berikut grafik dan narasinya/);
  assert.match(cleaned, /Semoga membantu!/);

  // Kuota 20 panggilan dalam 5 detik per chatId (Hermes telegram_draft_budget.py)
  const peerId = `peer_budget_${Date.now()}`;
  let allowed = 0;
  for (let i = 0; i < 25; i++) {
    if (claimTelegramAiAction(peerId)) allowed++;
  }
  assert.equal(allowed, 20, "Maksimal 20 aksi draft/typing dalam jendela 5 detik per peer");
});

test("HermesClient Codex Responses parity: auto-failover chat_completions_disabled, synthetic keepalive filter, & multi-turn tool call", async () => {
  resetRouteVerdicts();
  const calls = [];
  const client = createHermesClient({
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

  assert.equal(calls.length, 2, "Otomatis beralih dari /chat/completions ke /responses saat chat_completions_disabled");
  assert.ok(calls[0].url.endsWith("/chat/completions"));
  assert.ok(calls[1].url.endsWith("/responses"));
  assert.deepEqual(calls[1].body.reasoning, { effort: "medium", summary: "auto" });
  assert.match(calls[1].body.prompt_cache_key, /^pck_[0-9a-f]{24}$/);
  assert.equal(text, "", "Spasi keepalive sintetis msg_ft_* diabaikan");
  assert.equal(tcs[0].id, "call_weather_1");
  assert.equal(tcs[0].name, "get_weather");
  assert.equal(tcs[0].args, '{"city":"Jakarta"}');

  // Non-stream dengan header palsu `text/event-stream` tetapi isi JSON `object: "response"` (quirk nyata xingchiapi)
  const fakeCtClient = createHermesClient({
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


