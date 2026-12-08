import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.js";
import { createApp, titleFromMessage } from "../server/app.js";

// Поддельный ИИ: отвечает эхом и запоминает, что ему передали
const calls = [];
async function fakeStreamReply({ mode, history, onText }) {
  calls.push({ mode, history });
  const reply = `Ответ (${mode}) на «${history.at(-1).content}»`;
  for (const part of reply.match(/.{1,5}/gsu)) onText(part);
  return { text: reply, stopReason: "end_turn" };
}

async function setup(options = {}) {
  const db = openDb(":memory:");
  const server = createApp(db, { streamReply: fakeStreamReply, ...options }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  const req = async (path, { method = "GET", body, signal } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", cookie },
      body: body && JSON.stringify(body),
      signal,
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };
  const register = (username) =>
    req("/api/auth/register", { method: "POST", body: { username, password: "secret123" } });
  const events = (sse) =>
    sse.data
      .split("\n\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l.slice(6)));
  return { db, server, base, req, register, events, logout: () => (cookie = ""), getCookie: () => cookie };
}

test("полный сценарий: регистрация, чат, стрим, название, перегенерация, правка, поиск, удаление", async (t) => {
  const { server, req, register, events } = await setup();
  t.after(() => server.close());

  // Конфиг отдаёт режимы, но не их промпты
  const cfg = await req("/api/config");
  assert.equal(cfg.data.appName, "Aurora AI");
  assert.deepEqual(
    cfg.data.modes.map((m) => m.id),
    ["general", "coder", "writer", "translator", "tutor"],
  );
  assert.ok(cfg.data.modes.every((m) => !("prompt" in m) && m.suggestions.length > 0));

  // Без входа чаты недоступны
  assert.equal((await req("/api/conversations")).status, 401);

  // Валидация регистрации
  assert.equal((await req("/api/auth/register", { method: "POST", body: { username: "an", password: "12345678" } })).status, 400);
  assert.equal((await req("/api/auth/register", { method: "POST", body: { username: "anna", password: "short" } })).status, 400);
  assert.equal((await register("anna")).status, 201);
  assert.equal((await req("/api/auth/me")).data.user.username, "anna");

  // Создание чата
  assert.equal((await req("/api/conversations", { method: "POST", body: { mode: "nope" } })).status, 400);
  const created = await req("/api/conversations", { method: "POST", body: { mode: "coder" } });
  assert.equal(created.status, 201);
  assert.equal(created.data.conversation.title, "Новый чат");
  assert.equal(created.data.conversation.mode, "coder");
  const id = created.data.conversation.id;

  // Сообщение: ответ приходит потоком, режим доходит до ИИ
  const sse = await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "  Как дела?  " } });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type"), /text\/event-stream/);
  const evts = events(sse);
  assert.ok(evts.filter((e) => e.type === "delta").length > 1);
  const done = evts.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.message.content, "Ответ (coder) на «Как дела?»");
  assert.equal(done.title, "Как дела?");
  assert.equal(done.truncated, false);
  assert.equal(calls.at(-1).mode, "coder");
  assert.deepEqual(calls.at(-1).history.map((m) => m.role), ["user"]);

  // Второе сообщение: название не меняется, история растёт
  const sse2 = await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "Ещё вопрос" } });
  assert.equal(events(sse2).at(-1).title, "Как дела?");
  assert.deepEqual(calls.at(-1).history.map((m) => m.role), ["user", "assistant", "user"]);

  const full = await req(`/api/conversations/${id}`);
  assert.equal(full.data.messages.length, 4);
  const lastAssistantId = full.data.messages.at(-1).id;

  // Перегенерация заменяет последний ответ новым (число сообщений прежнее)
  const regen = await req(`/api/conversations/${id}/regenerate`, { method: "POST" });
  assert.equal(regen.status, 200);
  assert.deepEqual(calls.at(-1).history.map((m) => m.role), ["user", "assistant", "user"]);
  const after = (await req(`/api/conversations/${id}`)).data.messages;
  assert.equal(after.length, 4);
  assert.notEqual(after.at(-1).id, lastAssistantId);

  // Переименование и смена режима
  assert.equal((await req(`/api/conversations/${id}`, { method: "PATCH", body: { title: "   " } })).status, 400);
  assert.equal((await req(`/api/conversations/${id}`, { method: "PATCH", body: { mode: "nope" } })).status, 400);
  const patched = await req(`/api/conversations/${id}`, { method: "PATCH", body: { title: "Мой чат", mode: "tutor" } });
  assert.equal(patched.data.conversation.title, "Мой чат");
  assert.equal(patched.data.conversation.mode, "tutor");

  // Поиск по названию и по тексту сообщений; спецсимволы LIKE ищутся буквально
  await new Promise((r) => setTimeout(r, 5));
  const second = (await req(`/api/conversations`, { method: "POST", body: {} })).data.conversation.id;
  assert.equal((await req("/api/conversations")).data.conversations.length, 2);
  assert.deepEqual((await req("/api/conversations?q=" + encodeURIComponent("Мой"))).data.conversations.map((c) => c.id), [id]);
  assert.deepEqual((await req("/api/conversations?q=" + encodeURIComponent("Ещё вопрос"))).data.conversations.map((c) => c.id), [id]);
  assert.equal((await req("/api/conversations?q=" + encodeURIComponent("%"))).data.conversations.length, 0);
  assert.equal((await req("/api/conversations?q=" + encodeURIComponent("_"))).data.conversations.length, 0);

  // Сверху — чат, который обновлялся последним: сначала новый, после сообщения — снова старый
  const ids = async () => (await req("/api/conversations")).data.conversations.map((c) => c.id);
  assert.deepEqual(await ids(), [second, id]);
  await new Promise((r) => setTimeout(r, 5));
  await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "снова я" } });
  assert.deepEqual(await ids(), [id, second]);

  // Удаление
  assert.equal((await req(`/api/conversations/${id}`, { method: "DELETE" })).status, 200);
  assert.equal((await req(`/api/conversations/${id}`)).status, 404);
  assert.equal((await req("/api/conversations")).data.conversations.length, 1);
});

test("валидация сообщений и неизвестные чаты", async (t) => {
  const { server, req, register } = await setup();
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;

  assert.equal((await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "   " } })).status, 400);
  assert.equal((await req(`/api/conversations/${id}/messages`, { method: "POST", body: {} })).status, 400);
  const tooLong = await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "а".repeat(20001) } });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.data.error, /20000/);
  // Ровно на границе — проходит
  assert.equal((await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "а".repeat(20000) } })).status, 200);

  assert.equal((await req("/api/conversations/9999")).status, 404);
  assert.equal((await req(`/api/conversations/${id}/regenerate`, { method: "POST" })).status, 200);
  const empty = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation.id;
  assert.equal((await req(`/api/conversations/${empty}/regenerate`, { method: "POST" })).status, 400);
  assert.equal((await req("/api/nothing")).status, 404);
});

test("чужие чаты недоступны, вход и выход", async (t) => {
  const { server, req, register, logout } = await setup();
  t.after(() => server.close());

  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;
  await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "секрет" } });

  logout();
  await register("boris");
  assert.equal((await req(`/api/conversations/${id}`)).status, 404);
  assert.equal((await req(`/api/conversations/${id}`, { method: "PATCH", body: { title: "x" } })).status, 404);
  assert.equal((await req(`/api/conversations/${id}`, { method: "DELETE" })).status, 404);
  assert.equal((await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "hi" } })).status, 404);
  assert.equal((await req(`/api/conversations/${id}/regenerate`, { method: "POST" })).status, 404);
  assert.equal((await req("/api/conversations?q=секрет")).data.conversations.length, 0);

  // Повторная регистрация имени без учёта регистра
  logout();
  assert.equal((await req("/api/auth/register", { method: "POST", body: { username: "ANNA", password: "secret123" } })).status, 409);
  assert.equal((await req("/api/auth/login", { method: "POST", body: { username: "anna", password: "wrong" } })).status, 401);
  assert.equal((await req("/api/auth/login", { method: "POST", body: { username: "ANNA", password: "secret123" } })).status, 200);
  assert.equal((await req(`/api/conversations/${id}`)).status, 200);

  // После выхода сессия недействительна
  await req("/api/auth/logout", { method: "POST" });
  assert.equal((await req("/api/auth/me")).data.user, null);
});

test("cookie сессии называется aurora_sid, чтобы не конфликтовать с Persona", async (t) => {
  const { server, register, getCookie } = await setup();
  t.after(() => server.close());
  await register("anna");
  assert.match(getCookie(), /^aurora_sid=/);
});

test("кнопка «Стоп»: поток завершается событием с тем же текстом, что сохранён в базе", async (t) => {
  let started;
  let chunks = ["Первая часть ", "ответа"];
  let gotChunks = new Promise((r) => (started = r));
  const hangingReply = async ({ onText, signal }) => {
    for (const c of chunks) onText(c);
    started();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const { server, req, register, events } = await setup({ streamReply: hangingReply });
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;

  // Ничего не запущено — останавливать нечего
  assert.deepEqual((await req(`/api/conversations/${id}/stop`, { method: "POST" })).data, { stopped: false });

  const pending = req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "Расскажи историю" } });
  await gotChunks;
  assert.deepEqual((await req(`/api/conversations/${id}/stop`, { method: "POST" })).data, { stopped: true });

  const evts = events(await pending);
  const last = evts.at(-1);
  assert.equal(last.type, "done");
  assert.equal(last.stopped, true);
  assert.equal(last.message.content, "Первая часть ответа");
  assert.deepEqual(
    (await req(`/api/conversations/${id}`)).data.messages.map((m) => [m.role, m.content]),
    [["user", "Расскажи историю"], ["assistant", "Первая часть ответа"]],
  );
  // После остановки запускать повторно «Стоп» нечего
  assert.deepEqual((await req(`/api/conversations/${id}/stop`, { method: "POST" })).data, { stopped: false });

  // «Стоп» до первого символа: приходит stopped, ничего не сохраняется, прежний ответ на месте
  chunks = [];
  gotChunks = new Promise((r) => (started = r));
  const before = (await req(`/api/conversations/${id}`)).data.messages;
  const regen = req(`/api/conversations/${id}/regenerate`, { method: "POST" });
  await gotChunks;
  await req(`/api/conversations/${id}/stop`, { method: "POST" });
  assert.equal(events(await regen).at(-1).type, "stopped");
  assert.deepEqual((await req(`/api/conversations/${id}`)).data.messages, before);
});

test("«Стоп» чужого чата недоступен", async (t) => {
  const { server, req, register, logout } = await setup();
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;
  logout();
  assert.equal((await req(`/api/conversations/${id}/stop`, { method: "POST" })).status, 401);
  await register("boris");
  assert.equal((await req(`/api/conversations/${id}/stop`, { method: "POST" })).status, 404);
});

test("обрыв соединения: уже сгенерированная часть ответа сохраняется", async (t) => {
  let started;
  const gotFirstChunk = new Promise((r) => (started = r));
  const hangingReply = async ({ onText, signal }) => {
    onText("Первая часть ");
    onText("ответа");
    started();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const { server, req, register } = await setup({ streamReply: hangingReply });
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;

  const controller = new AbortController();
  const pending = req(`/api/conversations/${id}/messages`, {
    method: "POST",
    body: { content: "Расскажи длинную историю" },
    signal: controller.signal,
  }).catch((e) => e);
  await gotFirstChunk;
  controller.abort();
  await pending;

  // Сервер замечает обрыв соединения асинхронно
  let messages = [];
  for (let i = 0; i < 50 && messages.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 20));
    messages = (await req(`/api/conversations/${id}`)).data.messages;
  }
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ["user", "Расскажи длинную историю"],
    ["assistant", "Первая часть ответа"],
  ]);
});

test("ошибка ИИ: клиент получает error, а старый ответ при перегенерации не пропадает", async (t) => {
  let fail = false;
  const flaky = async (args) => {
    if (fail) throw new Error("boom");
    return fakeStreamReply(args);
  };
  const { server, req, register, events } = await setup({ streamReply: flaky });
  t.after(() => server.close());
  const origError = console.error;
  console.error = () => {};
  t.after(() => (console.error = origError));

  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;
  await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "привет" } });
  const before = (await req(`/api/conversations/${id}`)).data.messages;
  assert.equal(before.length, 2);

  fail = true;
  const regen = await req(`/api/conversations/${id}/regenerate`, { method: "POST" });
  assert.equal(events(regen).at(-1).type, "error");
  assert.deepEqual((await req(`/api/conversations/${id}`)).data.messages, before);

  // Если ответа не было вовсе, «повторить» работает без дублирования вопроса
  const second = await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "ещё" } });
  assert.equal(events(second).at(-1).type, "error");
  assert.equal((await req(`/api/conversations/${id}`)).data.messages.length, 3);
  fail = false;
  const retry = await req(`/api/conversations/${id}/regenerate`, { method: "POST" });
  assert.equal(events(retry).at(-1).type, "done");
  assert.deepEqual(
    (await req(`/api/conversations/${id}`)).data.messages.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
  );
});

test("отказ модели и обрезанный ответ", async (t) => {
  let mode = "refusal";
  const reply = async ({ onText }) =>
    mode === "refusal"
      ? { text: "", stopReason: "refusal" }
      : (onText("длинный текст"), { text: "длинный текст", stopReason: "max_tokens" });
  const { server, req, register, events } = await setup({ streamReply: reply });
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;

  const refused = events(await req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "a" } }));
  assert.equal(refused.at(-1).type, "error");
  assert.equal((await req(`/api/conversations/${id}`)).data.messages.length, 1);

  mode = "truncated";
  const cut = events(await req(`/api/conversations/${id}/regenerate`, { method: "POST" }));
  assert.equal(cut.at(-1).type, "done");
  assert.equal(cut.at(-1).truncated, true);
});

test("лимит сообщений в минуту", async (t) => {
  const { server, req, register } = await setup({ messagesPerMinute: 2 });
  t.after(() => server.close());
  await register("anna");
  const { id } = (await req("/api/conversations", { method: "POST", body: {} })).data.conversation;
  const send = () => req(`/api/conversations/${id}/messages`, { method: "POST", body: { content: "hi" } });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
});

test("заголовки безопасности и ошибки разбора JSON", async (t) => {
  const { server, base } = await setup();
  t.after(() => server.close());
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("x-powered-by"), null);

  const bad = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{oops",
  });
  assert.equal(bad.status, 400);
  const huge = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "а".repeat(300_000) }),
  });
  assert.equal(huge.status, 413);
});

test("titleFromMessage: одна строка, не длиннее 60 символов", () => {
  assert.equal(titleFromMessage("Привет\n\n  мир"), "Привет мир");
  const long = titleFromMessage("слово ".repeat(30));
  assert.ok(long.length <= 60 && long.endsWith("…"));
  assert.equal(titleFromMessage("   "), "Новый чат");
});
