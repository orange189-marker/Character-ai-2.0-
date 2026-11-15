export const config = {
  appName: process.env.APP_NAME || "Persona",
  port: Number(process.env.PORT) || 3000,
  dbPath: process.env.DB_PATH || "./data/persona.db",
  aiModel: process.env.AI_MODEL || "claude-opus-5-5",
  aiEffort: process.env.AI_EFFORT || "low",
  aiMaxTokens: Number(process.env.AI_MAX_TOKENS) || 16000,
  // Сколько последних сообщений чата отправлять модели
  historyLimit: Number(process.env.HISTORY_LIMIT) || 200,
  // Лимит сообщений на пользователя в минуту
  messagesPerMinute: Number(process.env.MESSAGES_PER_MINUTE) || 20,
  sessionDays: 30,
};
