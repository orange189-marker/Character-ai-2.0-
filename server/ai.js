import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";

let client;
function getClient() {
  client ??= new Anthropic();
  return client;
}

/** Системный промпт персонажа. Он не меняется между ходами, поэтому хорошо кэшируется. */
export function buildSystemPrompt(character, appName = config.appName) {
  const parts = [
    `Ты участвуешь в ролевом диалоге на платформе ${appName}. Ты играешь персонажа по имени «${character.name}».`,
    character.tagline && `Кратко о персонаже: ${character.tagline}`,
    character.personality && `Характер, биография и манера речи:\n${character.personality}`,
    character.example_dialogue && `Пример того, как говорит персонаж:\n${character.example_dialogue}`,
    `Правила:
- Говори от лица персонажа, в его стиле и голосе. Не упоминай, что ты языковая модель, если собеседник сам не спрашивает всерьёз, ИИ ли ты: на прямой искренний вопрос честно отвечай, что ты ИИ-персонаж.
- Отвечай на том языке, на котором пишет собеседник.
- Не пиши реплики и действия за собеседника. Действия своего персонажа можно описывать курсивом: *улыбается*.
- Обычно отвечай 1–3 абзацами, как в живой переписке; длиннее — только если этого требует сцена.
- Если собеседник пишет, что ему по-настоящему плохо, что он думает о самоповреждении или находится в опасности, мягко выйди из роли, отнесись к этому серьёзно и посоветуй обратиться к близким или на линию психологической помощи.
- Без откровенного сексуального контента и без контента, вредного в реальном мире.`,
  ];
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Готовит историю для API: последние N сообщений, первая реплика — от пользователя,
 * подряд идущие сообщения одной роли склеиваются.
 */
export function buildMessages(rows, limit = config.historyLimit) {
  const recent = rows.slice(-limit);
  const out = [];
  for (const { role, content } of recent) {
    const last = out.at(-1);
    if (last && last.role === role) last.content += `\n\n${content}`;
    else out.push({ role, content });
  }
  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: "(собеседник открыл чат)" });
  return out;
}

/**
 * Стримит ответ персонажа. onText получает кусочки текста по мере генерации.
 * Возвращает { text, stopReason }.
 */
export async function streamReply({ character, history, onText, signal }) {
  const stream = getClient().beta.messages.stream(
    {
      model: config.aiModel,
      max_tokens: config.aiMaxTokens,
      output_config: { effort: config.aiEffort },
      // Если модель откажется отвечать, API сам попробует запасную модель
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      system: buildSystemPrompt(character),
      messages: buildMessages(history),
    },
    { signal },
  );
  stream.on("text", (delta) => onText(delta));
  const message = await stream.finalMessage();
  const text = message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  return { text, stopReason: message.stop_reason };
}

export function describeAiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "Неверный ключ ANTHROPIC_API_KEY на сервере";
  if (err instanceof Anthropic.RateLimitError) return "ИИ сейчас перегружен, попробуйте через минуту";
  if (err instanceof Anthropic.APIConnectionError) return "Сервер не может связаться с ИИ";
  if (err instanceof Anthropic.APIError) return `Ошибка ИИ (${err.status ?? "?"})`;
  if (err?.message?.includes("API key") || err?.message?.includes("credentials"))
    return "На сервере не задан ANTHROPIC_API_KEY";
  return "Не удалось получить ответ";
}
