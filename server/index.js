import { config } from "./config.js";
import { openDb } from "./db.js";
import { seedIfEmpty } from "./seed.js";
import { createApp } from "./app.js";

const db = openDb();
seedIfEmpty(db);
db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn("⚠️  ANTHROPIC_API_KEY не задан — персонажи не смогут отвечать. Скопируйте .env.example в .env и укажите ключ.");
}

createApp(db).listen(config.port, () => {
  console.log(`${config.appName} запущен: http://localhost:${config.port}`);
});
