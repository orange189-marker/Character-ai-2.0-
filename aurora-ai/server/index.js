import { config } from "./config.js";
import { openDb } from "./db.js";
import { createApp } from "./app.js";

const db = openDb();

// Чистим просроченные сессии при старте и раз в час
const cleanup = () => db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
cleanup();
setInterval(cleanup, 3600_000).unref();

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn(
    "⚠️  ANTHROPIC_API_KEY не задан — ассистент не сможет отвечать. Скопируйте .env.example в .env и укажите ключ.",
  );
}

createApp(db).listen(config.port, () => {
  console.log(`${config.appName} запущен: http://localhost:${config.port}`);
});
