import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { hashPassword, verifyPassword, createSession, destroySession, loadUser, requireUser } from "./auth.js";
import * as ai from "./ai.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const LIMITS = {
  name: 60,
  tagline: 200,
  personality: 6000,
  greeting: 2000,
  example_dialogue: 4000,
  category: 40,
  avatar: 16,
  message: 8000,
};

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function characterFromBody(body) {
  const color = /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : "#7c5cff";
  return {
    name: str(body.name, LIMITS.name),
    avatar: str(body.avatar, LIMITS.avatar) || "🙂",
    color,
    tagline: str(body.tagline, LIMITS.tagline),
    personality: str(body.personality, LIMITS.personality),
    greeting: str(body.greeting, LIMITS.greeting),
    example_dialogue: str(body.example_dialogue, LIMITS.example_dialogue),
    category: str(body.category, LIMITS.category) || "Разное",
    is_public: body.is_public === false ? 0 : 1,
  };
}

/** Простой лимит запросов в памяти: N сообщений в минуту на пользователя. */
function rateLimiter(perMinute) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const list = (hits.get(req.user.id) || []).filter((t) => now - t < 60_000);
    if (list.length >= perMinute) return res.status(429).json({ error: "Слишком много сообщений, подождите минуту" });
    list.push(now);
    hits.set(req.user.id, list);
    next();
  };
}

export function createApp(db, { streamReply = ai.streamReply } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(loadUser(db));

  const q = {
    characterById: db.prepare("SELECT * FROM characters WHERE id = ?"),
    chatById: db.prepare("SELECT * FROM chats WHERE id = ?"),
    messages: db.prepare("SELECT id, role, content, created_at FROM messages WHERE chat_id = ? ORDER BY id"),
    insertMessage: db.prepare("INSERT INTO messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)"),
    touchChat: db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?"),
  };

  const canSee = (c, user) => c && (c.is_public || (user && c.owner_id === user.id));

  // ---------- Общее ----------
  app.get("/api/config", (_req, res) => res.json({ appName: config.appName }));

  // ---------- Аккаунт ----------
  app.post("/api/auth/register", (req, res) => {
    const username = str(req.body.username, 32);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!/^[\p{L}\p{N}_.-]{3,32}$/u.test(username))
      return res.status(400).json({ error: "Имя: 3–32 символа, буквы, цифры, _ . -" });
    if (password.length < 8) return res.status(400).json({ error: "Пароль должен быть не короче 8 символов" });
    if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(username))
      return res.status(409).json({ error: "Такое имя уже занято" });
    const { lastInsertRowid } = db
      .prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)")
      .run(username, hashPassword(password), Date.now());
    createSession(db, res, Number(lastInsertRowid));
    res.status(201).json({ user: { id: Number(lastInsertRowid), username } });
  });

  app.post("/api/auth/login", (req, res) => {
    const username = str(req.body.username, 32);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
    if (!user || !verifyPassword(password, user.password_hash))
      return res.status(401).json({ error: "Неверное имя или пароль" });
    createSession(db, res, user.id);
    res.json({ user: { id: user.id, username: user.username } });
  });

  app.post("/api/auth/logout", (req, res) => {
    destroySession(db, req, res);
    res.json({ ok: true });
  });

  app.get("/api/auth/me", (req, res) => res.json({ user: req.user }));

  // ---------- Персонажи ----------
  app.get("/api/characters", (req, res) => {
    const search = str(req.query.q, 100);
    const category = str(req.query.category, LIMITS.category);
    const mine = req.query.mine === "1" && req.user;
    const where = [];
    const params = [];
    if (mine) {
      where.push("c.owner_id = ?");
      params.push(req.user.id);
    } else {
      where.push("(c.is_public = 1 OR c.owner_id = ?)");
      params.push(req.user?.id ?? -1);
    }
    if (search) {
      where.push("(c.name LIKE ? OR c.tagline LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }
    if (category) {
      where.push("c.category = ?");
      params.push(category);
    }
    const rows = db
      .prepare(
        `SELECT c.id, c.name, c.avatar, c.color, c.tagline, c.category, c.is_public, c.chat_count, c.owner_id,
                u.username AS author
         FROM characters c LEFT JOIN users u ON u.id = c.owner_id
         WHERE ${where.join(" AND ")}
         ORDER BY c.chat_count DESC, c.id DESC LIMIT 200`,
      )
      .all(...params);
    const categories = db
      .prepare("SELECT DISTINCT category FROM characters WHERE is_public = 1 ORDER BY category")
      .all()
      .map((r) => r.category);
    res.json({ characters: rows, categories });
  });

  app.get("/api/characters/:id", (req, res) => {
    const c = q.characterById.get(Number(req.params.id));
    if (!canSee(c, req.user)) return res.status(404).json({ error: "Персонаж не найден" });
    const author = c.owner_id ? db.prepare("SELECT username FROM users WHERE id = ?").get(c.owner_id)?.username : null;
    res.json({ character: { ...c, author, editable: !!req.user && c.owner_id === req.user.id } });
  });

  app.post("/api/characters", requireUser, (req, res) => {
    const c = characterFromBody(req.body);
    if (!c.name) return res.status(400).json({ error: "Укажите имя персонажа" });
    if (!c.greeting) return res.status(400).json({ error: "Укажите первое сообщение персонажа" });
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO characters (owner_id, name, avatar, color, tagline, personality, greeting, example_dialogue, category, is_public, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(req.user.id, c.name, c.avatar, c.color, c.tagline, c.personality, c.greeting, c.example_dialogue, c.category, c.is_public, Date.now());
    res.status(201).json({ character: q.characterById.get(lastInsertRowid) });
  });

  app.put("/api/characters/:id", requireUser, (req, res) => {
    const existing = q.characterById.get(Number(req.params.id));
    if (!existing || existing.owner_id !== req.user.id) return res.status(404).json({ error: "Персонаж не найден" });
    const c = characterFromBody(req.body);
    if (!c.name || !c.greeting) return res.status(400).json({ error: "Имя и первое сообщение обязательны" });
    db.prepare(
      `UPDATE characters SET name=?, avatar=?, color=?, tagline=?, personality=?, greeting=?, example_dialogue=?, category=?, is_public=?
       WHERE id = ?`,
    ).run(c.name, c.avatar, c.color, c.tagline, c.personality, c.greeting, c.example_dialogue, c.category, c.is_public, existing.id);
    res.json({ character: q.characterById.get(existing.id) });
  });

  app.delete("/api/characters/:id", requireUser, (req, res) => {
    const existing = q.characterById.get(Number(req.params.id));
    if (!existing || existing.owner_id !== req.user.id) return res.status(404).json({ error: "Персонаж не найден" });
    db.prepare("DELETE FROM characters WHERE id = ?").run(existing.id);
    res.json({ ok: true });
  });

  // ---------- Чаты ----------
  const loadOwnChat = (req, res) => {
    const chat = q.chatById.get(Number(req.params.id));
    if (!chat || chat.user_id !== req.user.id) {
      res.status(404).json({ error: "Чат не найден" });
      return null;
    }
    return chat;
  };

  app.get("/api/chats", requireUser, (req, res) => {
    const chats = db
      .prepare(
        `SELECT ch.id, ch.updated_at, c.id AS character_id, c.name, c.avatar, c.color,
                (SELECT content FROM messages m WHERE m.chat_id = ch.id ORDER BY m.id DESC LIMIT 1) AS last_message
         FROM chats ch JOIN characters c ON c.id = ch.character_id
         WHERE ch.user_id = ? ORDER BY ch.updated_at DESC LIMIT 100`,
      )
      .all(req.user.id);
    res.json({ chats });
  });

  app.post("/api/chats", requireUser, (req, res) => {
    const c = q.characterById.get(Number(req.body.characterId));
    if (!canSee(c, req.user)) return res.status(404).json({ error: "Персонаж не найден" });
    const now = Date.now();
    const { lastInsertRowid } = db
      .prepare("INSERT INTO chats (user_id, character_id, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run(req.user.id, c.id, now, now);
    q.insertMessage.run(lastInsertRowid, "assistant", c.greeting, now);
    db.prepare("UPDATE characters SET chat_count = chat_count + 1 WHERE id = ?").run(c.id);
    res.status(201).json({ chat: { id: Number(lastInsertRowid) } });
  });

  app.get("/api/chats/:id", requireUser, (req, res) => {
    const chat = loadOwnChat(req, res);
    if (!chat) return;
    const c = q.characterById.get(chat.character_id);
    res.json({
      chat: { id: chat.id, character_id: chat.character_id },
      character: { id: c.id, name: c.name, avatar: c.avatar, color: c.color, tagline: c.tagline },
      messages: q.messages.all(chat.id),
    });
  });

  app.delete("/api/chats/:id", requireUser, (req, res) => {
    const chat = loadOwnChat(req, res);
    if (!chat) return;
    db.prepare("DELETE FROM chats WHERE id = ?").run(chat.id);
    res.json({ ok: true });
  });

  /** Генерирует ответ персонажа и стримит его клиенту через Server-Sent Events. */
  async function respond(req, res, chat) {
    const character = q.characterById.get(chat.character_id);
    const history = q.messages.all(chat.id);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });

    try {
      const { text, stopReason } = await streamReply({
        character,
        history,
        signal: abort.signal,
        onText: (delta) => send({ type: "delta", text: delta }),
      });
      if (stopReason === "refusal" || !text.trim()) {
        send({ type: "error", error: "Персонаж не смог ответить на это сообщение. Попробуйте переформулировать." });
      } else {
        const now = Date.now();
        const { lastInsertRowid } = q.insertMessage.run(chat.id, "assistant", text, now);
        q.touchChat.run(now, chat.id);
        send({ type: "done", message: { id: Number(lastInsertRowid), role: "assistant", content: text, created_at: now } });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        console.error("AI error:", err);
        send({ type: "error", error: ai.describeAiError(err) });
      }
    }
    res.end();
  }

  const limitMessages = rateLimiter(config.messagesPerMinute);

  app.post("/api/chats/:id/messages", requireUser, limitMessages, async (req, res) => {
    const chat = loadOwnChat(req, res);
    if (!chat) return;
    const content = str(req.body.content, LIMITS.message);
    if (!content) return res.status(400).json({ error: "Пустое сообщение" });
    const now = Date.now();
    const { lastInsertRowid } = q.insertMessage.run(chat.id, "user", content, now);
    q.touchChat.run(now, chat.id);
    res.setHeader("X-User-Message-Id", String(lastInsertRowid));
    await respond(req, res, chat);
  });

  // Перегенерировать последний ответ персонажа
  app.post("/api/chats/:id/regenerate", requireUser, limitMessages, async (req, res) => {
    const chat = loadOwnChat(req, res);
    if (!chat) return;
    const msgs = q.messages.all(chat.id);
    const last = msgs.at(-1);
    if (!last || msgs.length < 2) return res.status(400).json({ error: "Нечего перегенерировать" });
    if (last.role === "assistant") db.prepare("DELETE FROM messages WHERE id = ?").run(last.id);
    await respond(req, res, chat);
  });

  // ---------- Фронтенд ----------
  app.use(express.static(path.join(here, "..", "public")));
  app.use("/api", (_req, res) => res.status(404).json({ error: "Не найдено" }));

  app.use((err, _req, res, _next) => {
    console.error(err);
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Некорректный JSON" });
    res.status(500).json({ error: "Внутренняя ошибка сервера" });
  });

  return app;
}
