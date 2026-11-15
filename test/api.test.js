import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import { buildMessages, buildSystemPrompt } from "../server/ai.js";

// Поддельный ИИ: отвечает эхом и запоминает, что ему передали
const calls = [];
async function fakeStreamReply({ character, history, onText }) {
  calls.push({ character, history });
  const reply = `${character.name}: ответ на «${history.at(-1).content}»`;
  for (const part of reply.match(/.{1,5}/gsu)) onText(part);
  return { text: reply, stopReason: "end_turn" };
}

async function setup() {
  const db = openDb(":memory:");
  seedIfEmpty(db);
  const server = createApp(db, { streamReply: fakeStreamReply }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  const req = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", cookie },
      body: body && JSON.stringify(body),
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  return { server, req, logout: () => (cookie = "") };
}

test("полный сценарий: регистрация, персонаж, чат, стрим, перегенерация", async (t) => {
  const { server, req, logout } = await setup();
  t.after(() => server.close());

  const list = await req("/api/characters");
  assert.equal(list.status, 200);
  assert.ok(list.data.characters.length >= 6);

  assert.equal((await req("/api/chats")).status, 401);

  assert.equal((await req("/api/auth/register", { method: "POST", body: { username: "an", password: "12345678" } })).status, 400);
  const reg = await req("/api/auth/register", { method: "POST", body: { username: "anna", password: "secret123" } });
  assert.equal(reg.status, 201);
  assert.equal((await req("/api/auth/me")).data.user.username, "anna");

  const created = await req("/api/characters", {
    method: "POST",
    body: { name: "Тест", greeting: "Привет, я тест", personality: "Весёлый", is_public: false },
  });
  assert.equal(created.status, 201);
  const charId = created.data.character.id;

  const chat = await req("/api/chats", { method: "POST", body: { characterId: charId } });
  assert.equal(chat.status, 201);
  const chatId = chat.data.chat.id;

  const sse = await req(`/api/chats/${chatId}/messages`, { method: "POST", body: { content: "Как дела?" } });
  assert.equal(sse.status, 200);
  const events = sse.data.split("\n\n").filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  assert.ok(events.some((e) => e.type === "delta"));
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.at(-1).message.content, "Тест: ответ на «Как дела?»");

  const history = calls.at(-1).history;
  assert.deepEqual(history.map((m) => m.role), ["assistant", "user"]);

  const full = await req(`/api/chats/${chatId}`);
  assert.equal(full.data.messages.length, 3);

  const regen = await req(`/api/chats/${chatId}/regenerate`, { method: "POST" });
  assert.equal(regen.status, 200);
  assert.equal((await req(`/api/chats/${chatId}`)).data.messages.length, 3);

  assert.equal((await req("/api/chats")).data.chats.length, 1);

  // Приватный персонаж и чужой чат недоступны другим
  logout();
  await req("/api/auth/register", { method: "POST", body: { username: "boris", password: "secret123" } });
  assert.equal((await req(`/api/characters/${charId}`)).status, 404);
  assert.equal((await req(`/api/chats/${chatId}`)).status, 404);
  assert.equal((await req(`/api/characters/${charId}`, { method: "DELETE" })).status, 404);

  // Вход с неверным паролем
  logout();
  assert.equal((await req("/api/auth/login", { method: "POST", body: { username: "anna", password: "wrong" } })).status, 401);
  assert.equal((await req("/api/auth/login", { method: "POST", body: { username: "ANNA", password: "secret123" } })).status, 200);
});

test("buildMessages: начинает с пользователя и склеивает подряд идущие роли", () => {
  const out = buildMessages([
    { role: "assistant", content: "Привет" },
    { role: "user", content: "a" },
    { role: "user", content: "b" },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "user"]);
  assert.equal(out[2].content, "a\n\nb");
});

test("системный промпт содержит имя и характер", () => {
  const p = buildSystemPrompt({ name: "Мира", tagline: "т", personality: "добрая", example_dialogue: "" }, "Persona");
  assert.match(p, /Мира/);
  assert.match(p, /добрая/);
  assert.match(p, /Persona/);
});
