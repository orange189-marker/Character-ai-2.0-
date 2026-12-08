export const config = {
  appName: process.env.APP_NAME || "Aurora AI",
  // 3100, чтобы Aurora AI можно было запускать рядом с Persona (порт 3000)
  port: Number(process.env.PORT) || 3100,
  dbPath: process.env.DB_PATH || "./data/aurora.db",
  aiModel: process.env.AI_MODEL || "claude-opus-5-5",
  aiEffort: process.env.AI_EFFORT || "medium",
  aiMaxTokens: Number(process.env.AI_MAX_TOKENS) || 32000,
  // Сколько последних сообщений чата отправлять модели
  historyLimit: Number(process.env.HISTORY_LIMIT) || 200,
  // Лимит сообщений на пользователя в минуту
  messagesPerMinute: Number(process.env.MESSAGES_PER_MINUTE) || 20,
  // Максимальная длина одного сообщения пользователя (символов)
  maxMessageLength: 20000,
  sessionDays: 30,
};
