import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { DEFAULT_TITLE } from "./db.js";
import { hashPassword, verifyPassword, createSession, destroySession, loadUser, requireUser } from "./auth.js";
import { DEFAULT_MODE, isMode, publicModes } from "./modes.js";
import * as ai from "./ai.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const LIMITS = { title: 80, search: 100 };

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Название чата по первому сообщению: первая непустая строка, не длиннее 60 символов. */
export function titleFromMessage(content) {
  const oneLine = content.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 59).trimEnd()}…` : oneLine || DEFAULT_TITLE;
}

/** Экранирует % и _ для LIKE ... ESCAPE '\'. */
const likePattern = (s) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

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

export function createApp(
  db,
  { streamReply = ai.streamReply, messagesPerMinute = config.messagesPerMinute } = {},
) {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    );
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  app.use(loadUser(db));

  const q = {
    conversationById: db.prepare("SELECT * FROM conversations WHERE id = ?"),
    messages: db.prepare("SELECT id, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id"),
    insertMessage: db.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)"),
    deleteMessage: db.prepare("DELETE FROM messages WHERE id = ?"),
    touch: db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?"),
  };

  const publicConversation = (c) => ({ id: c.id, title: c.title, mode: c.mode, updated_at: c.updated_at });

  // ---------- Общее ----------
  app.get("/api/config", (_req, res) =>
    res.json({ appName: config.appName, modes: publicModes(), maxMessageLength: config.maxMessageLength }),
  );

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

  // ---------- Чаты ----------
  const loadOwn = (req, res) => {
    const conv = q.conversationById.get(Number(req.params.id));
    if (!conv || conv.user_id !== req.user.id) {
      res.status(404).json({ error: "Чат не найден" });
      return null;
    }
    return conv;
  };

  app.get("/api/conversations", requireUser, (req, res) => {
    const search = str(req.query.q, LIMITS.search);
    const where = ["c.user_id = ?"];
    const params = [req.user.id];
    if (search) {
      const like = likePattern(search);
      where.push(
        `(c.title LIKE ? ESCAPE '\\' OR EXISTS (
           SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ? ESCAPE '\\'))`,
      );
      params.push(like, like);
    }
    const conversations = db
      .prepare(
        `SELECT c.id, c.title, c.mode, c.updated_at FROM conversations c
         WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC, c.id DESC LIMIT 200`,
      )
      .all(...params);
    res.json({ conversations });
  });

  app.post("/api/conversations", requireUser, (req, res) => {
    const mode = req.body.mode ?? DEFAULT_MODE;
    if (!isMode(mode)) return res.status(400).json({ error: "Неизвестный режим" });
    const now = Date.now();
    const { lastInsertRowid } = db
      .prepare("INSERT INTO conversations (user_id, title, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(req.user.id, DEFAULT_TITLE, mode, now, now);
    res.status(201).json({ conversation: publicConversation(q.conversationById.get(lastInsertRowid)) });
  });

  app.get("/api/conversations/:id", requireUser, (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    res.json({ conversation: publicConversation(conv), messages: q.messages.all(conv.id) });
  });

  app.patch("/api/conversations/:id", requireUser, (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    let { title, mode } = conv;
    if (req.body.title !== undefined) {
      title = str(req.body.title, LIMITS.title);
      if (!title) return res.status(400).json({ error: "Название не может быть пустым" });
    }
    if (req.body.mode !== undefined) {
      if (!isMode(req.body.mode)) return res.status(400).json({ error: "Неизвестный режим" });
      mode = req.body.mode;
    }
    db.prepare("UPDATE conversations SET title = ?, mode = ? WHERE id = ?").run(title, mode, conv.id);
    res.json({ conversation: publicConversation(q.conversationById.get(conv.id)) });
  });

  app.delete("/api/conversations/:id", requireUser, (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    db.prepare("DELETE FROM conversations WHERE id = ?").run(conv.id);
    res.json({ ok: true });
  });

  // Идущие сейчас генерации: id чата -> контроллеры отмены (для кнопки «Стоп»)
  const active = new Map();

  /**
   * Генерирует ответ и стримит его клиенту через Server-Sent Events.
   * replaceId — сообщение, которое заменит новый ответ (перегенерация): старый ответ
   * удаляется только после того, как новый сохранён, поэтому при ошибке он не пропадает.
   */
  async function respond(req, res, conv, history, replaceId = null) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (data) => {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const running = active.get(conv.id) ?? new Set();
    running.add(abort);
    active.set(conv.id, running);

    const save = (content) => {
      const now = Date.now();
      const { lastInsertRowid } = q.insertMessage.run(conv.id, "assistant", content, now);
      if (replaceId) q.deleteMessage.run(replaceId);
      q.touch.run(now, conv.id);
      return { id: Number(lastInsertRowid), role: "assistant", content, created_at: now };
    };

    let partial = "";
    try {
      const { text, stopReason } = await streamReply({
        mode: conv.mode,
        history,
        signal: abort.signal,
        onText: (delta) => {
          partial += delta;
          send({ type: "delta", text: delta });
        },
      });
      if (stopReason === "refusal" || !text.trim()) {
        send({ type: "error", error: "Ассистент не смог ответить на это сообщение. Попробуйте переформулировать." });
      } else {
        const message = save(text);
        const title = q.conversationById.get(conv.id).title;
        send({ type: "done", message, title, truncated: stopReason === "max_tokens" });
      }
    } catch (err) {
      if (abort.signal.aborted) {
        // «Стоп» или обрыв соединения: сохраняем то, что успело сгенерироваться. Если клиент ещё на связи
        // (кнопка «Стоп»), он получает ровно сохранённый текст, поэтому на экране и в базе одно и то же.
        if (partial.trim()) {
          const message = save(partial);
          send({ type: "done", message, title: q.conversationById.get(conv.id).title, stopped: true });
        } else {
          send({ type: "stopped" });
        }
      } else {
        console.error("AI error:", err);
        send({ type: "error", error: ai.describeAiError(err) });
      }
    } finally {
      running.delete(abort);
      if (!running.size) active.delete(conv.id);
    }
    res.end();
  }

  const limitMessages = rateLimiter(messagesPerMinute);

  app.post("/api/conversations/:id/messages", requireUser, limitMessages, async (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    const content = typeof req.body.content === "string" ? req.body.content.trim() : "";
    if (!content) return res.status(400).json({ error: "Пустое сообщение" });
    if (content.length > config.maxMessageLength)
      return res
        .status(400)
        .json({ error: `Сообщение слишком длинное: максимум ${config.maxMessageLength} символов` });

    const now = Date.now();
    q.insertMessage.run(conv.id, "user", content, now);
    q.touch.run(now, conv.id);
    if (conv.title === DEFAULT_TITLE) {
      conv.title = titleFromMessage(content);
      db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(conv.title, conv.id);
    }
    await respond(req, res, conv, q.messages.all(conv.id));
  });

  // Перегенерировать последний ответ (или повторить запрос, если ответа ещё нет)
  app.post("/api/conversations/:id/regenerate", requireUser, limitMessages, async (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    const msgs = q.messages.all(conv.id);
    const last = msgs.at(-1);
    const history = last?.role === "assistant" ? msgs.slice(0, -1) : msgs;
    if (!history.some((m) => m.role === "user")) return res.status(400).json({ error: "Нечего перегенерировать" });
    await respond(req, res, conv, history, last?.role === "assistant" ? last.id : null);
  });

  // Кнопка «Стоп»: прерывает идущую генерацию. Поток ответа завершится событием с сохранённым текстом.
  app.post("/api/conversations/:id/stop", requireUser, (req, res) => {
    const conv = loadOwn(req, res);
    if (!conv) return;
    const running = active.get(conv.id);
    for (const controller of running ?? []) controller.abort();
    res.json({ stopped: Boolean(running?.size) });
  });

  // ---------- Фронтенд ----------
  app.use(express.static(path.join(here, "..", "public")));
  app.use("/api", (_req, res) => res.status(404).json({ error: "Не найдено" }));

  app.use((err, _req, res, _next) => {
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Некорректный JSON" });
    if (err.type === "entity.too.large") return res.status(413).json({ error: "Запрос слишком большой" });
    console.error(err);
    res.status(500).json({ error: "Внутренняя ошибка сервера" });
  });

  return app;
}
