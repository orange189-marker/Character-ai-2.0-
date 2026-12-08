import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { buildMessages, buildSystemPrompt } from "../server/ai.js";
import { MODES, getMode, isMode, publicModes } from "../server/modes.js";

test("buildMessages: начинает с пользователя и склеивает подряд идущие роли", () => {
  const out = buildMessages([
    { role: "assistant", content: "лишнее приветствие" },
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
  ]);
  assert.deepEqual(out, [
    { role: "user", content: "a\n\nb" },
    { role: "assistant", content: "c" },
  ]);
});

test("buildMessages: берёт только последние N сообщений и не начинает с ответа ассистента", () => {
  const rows = [
    { role: "user", content: "1" },
    { role: "assistant", content: "2" },
    { role: "user", content: "3" },
    { role: "assistant", content: "4" },
  ];
  assert.deepEqual(buildMessages(rows, 3).map((m) => m.content), ["3", "4"]);
  assert.deepEqual(buildMessages([], 3), []);
});

test("системный промпт: общие правила, имя приложения и инструкция режима", () => {
  for (const mode of MODES) {
    const p = buildSystemPrompt(mode.id, "Aurora AI");
    assert.match(p, /Aurora AI/);
    assert.match(p, /Markdown/);
    assert.ok(p.endsWith(mode.prompt), `${mode.id}: промпт режима должен идти последним`);
  }
  // Неизвестный режим безопасно сводится к универсальному
  assert.equal(buildSystemPrompt("nope"), buildSystemPrompt("general"));
  // Промпт не содержит ничего изменчивого, иначе кэш промпта будет сбрасываться
  assert.equal(buildSystemPrompt("coder"), buildSystemPrompt("coder"));
});

test("режимы: у каждого есть id, название, значок, подсказки и промпт; клиенту промпты не отдаются", () => {
  assert.equal(new Set(MODES.map((m) => m.id)).size, MODES.length);
  for (const m of MODES) {
    assert.ok(m.name && m.icon && m.description && m.prompt && m.suggestions.length >= 3, m.id);
  }
  assert.ok(isMode("coder") && !isMode("hacker"));
  assert.equal(getMode("nope").id, "general");
  assert.ok(publicModes().every((m) => !("prompt" in m)));
});

// ---------- Настоящий SDK против поддельного сервера Anthropic ----------

let fake;
let baseUrl;
const seen = [];
let respond;

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

function streamBody(parts, stopReason = "end_turn") {
  return [
    sse("message_start", {
      message: {
        id: "msg_test", type: "message", role: "assistant", model: "claude-opus-5-5",
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
      },
    }),
    sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    ...parts.map((text) => sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } })),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } }),
    sse("message_stop", {}),
  ].join("");
}

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || "{}") });
      respond(res);
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${fake.address().port}`;
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  process.env.ANTHROPIC_API_KEY = "test-key";
});

after(() => fake.close());

test("streamReply: правильный запрос к API и разбор потока", async () => {
  respond = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(streamBody(["Привет", ", ", "мир!"]));
  };
  seen.length = 0;
  const { streamReply } = await import("../server/ai.js");
  const chunks = [];
  const result = await streamReply({
    mode: "coder",
    history: [
      { role: "user", content: "Привет" },
      { role: "assistant", content: "Здравствуйте" },
      { role: "user", content: "Как дела?" },
    ],
    onText: (t) => chunks.push(t),
  });

  assert.deepEqual(chunks, ["Привет", ", ", "мир!"]);
  assert.deepEqual(result, { text: "Привет, мир!", stopReason: "end_turn" });

  const [{ url, headers, body }] = seen;
  assert.match(url, /\/v1\/messages/);
  assert.equal(headers.authorization, "Bearer test-key");
  assert.match(headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.equal(body.model, "claude-opus-5-5");
  assert.equal(body.stream, true);
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.equal(body.fallbacks, "default");
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.equal(body.max_tokens, 32000);
  assert.equal(body.system, buildSystemPrompt("coder"));
  assert.deepEqual(body.messages.map((m) => [m.role, m.content]), [
    ["user", "Привет"],
    ["assistant", "Здравствуйте"],
    ["user", "Как дела?"],
  ]);
  // Thinking не отключаем: Claude Opus 5.5 не принимает disabled, а omit даёт adaptive
  assert.ok(!("thinking" in body) || body.thinking.type === "adaptive");
});

test("streamReply: причина остановки max_tokens и отказ передаются наверх", async () => {
  const { streamReply } = await import("../server/ai.js");

  respond = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(streamBody(["обрезано"], "max_tokens"));
  };
  assert.equal((await streamReply({ mode: "general", history: [{ role: "user", content: "x" }], onText() {} })).stopReason, "max_tokens");

  respond = (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(streamBody([], "refusal"));
  };
  const refused = await streamReply({ mode: "general", history: [{ role: "user", content: "x" }], onText() {} });
  assert.deepEqual(refused, { text: "", stopReason: "refusal" });
});

test("describeAiError: понятные сообщения для ошибок API", async () => {
  const { streamReply, describeAiError } = await import("../server/ai.js");
  const fail = async (status, type) => {
    respond = (res) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type, message: "x" } }));
    };
    try {
      await streamReply({ mode: "general", history: [{ role: "user", content: "x" }], onText() {} });
    } catch (err) {
      return describeAiError(err);
    }
    assert.fail("ожидалась ошибка");
  };
  assert.match(await fail(401, "authentication_error"), /ANTHROPIC_API_KEY/);
  assert.match(await fail(400, "invalid_request_error"), /Ошибка ИИ \(400\)/);
  assert.equal(describeAiError(new Error("weird")), "Не удалось получить ответ");
  assert.match(describeAiError(new Error("Could not resolve authentication: API key missing")), /не задан ANTHROPIC_API_KEY/);
});
