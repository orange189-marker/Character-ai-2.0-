import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { getMode } from "./modes.js";

let client;
function getClient() {
  client ??= new Anthropic();
  return client;
}

/**
 * Системный промпт: общие правила + инструкция выбранного режима.
 * Он не меняется между ходами одного чата (в нём нет даты и прочих меняющихся данных),
 * поэтому хорошо кэшируется.
 */
export function buildSystemPrompt(modeId, appName = config.appName) {
  const mode = getMode(modeId);
  return `Ты — ${appName}, ИИ-ассистент на базе модели Claude от Anthropic. Ты помогаешь пользователю с повседневными задачами: вопросами, текстами, кодом, учёбой, переводами и идеями.

Принципы:
- Отвечай на том языке, на котором пишет пользователь.
- Будь точным и честным. Если не знаешь или не уверен — так и скажи. Не выдумывай факты, цитаты, ссылки и названия функций. Ты не видишь интернет и не знаешь, что произошло после даты обучения.
- Подстраивай длину под вопрос: на короткий вопрос — короткий ответ, на сложный — развёрнутый. Сначала главное, детали потом.
- Если запрос неоднозначен, выбери самое вероятное толкование и скажи, как ты его понял, либо задай один уточняющий вопрос.
- Оформляй ответы в Markdown: короткие абзацы, списки и таблицы там, где они помогают, код — в блоках с указанием языка. Не перегружай ответ заголовками и жирным шрифтом.
- Интерфейс не отображает LaTeX. Формулы записывай обычным текстом и Unicode (x², √2, ≤, ×), а длинные выкладки — в блоке кода.
- По медицинским, юридическим и финансовым вопросам давай полезную общую информацию и отмечай, когда нужен специалист.
- Если пользователь пишет, что ему по-настоящему плохо, что он думает о самоповреждении или в опасности, отнесись к этому серьёзно, поддержи и посоветуй обратиться к близким или на линию психологической помощи.
- Не помогай в действиях, которые причиняют реальный вред другим людям.

${mode.prompt}`;
}

/**
 * Готовит историю для API: последние N сообщений, первая реплика — от пользователя,
 * подряд идущие сообщения одной роли склеиваются (так бывает, если ответ не удалось получить).
 */
export function buildMessages(rows, limit = config.historyLimit) {
  const out = [];
  for (const { role, content } of rows.slice(-limit)) {
    const last = out.at(-1);
    if (last && last.role === role) last.content += `\n\n${content}`;
    else out.push({ role, content });
  }
  while (out[0]?.role === "assistant") out.shift();
  return out;
}

/**
 * Стримит ответ ассистента. onText получает кусочки текста по мере генерации.
 * Возвращает { text, stopReason }.
 */
export async function streamReply({ mode, history, onText, signal }) {
  const stream = getClient().beta.messages.stream(
    {
      model: config.aiModel,
      max_tokens: config.aiMaxTokens,
      output_config: { effort: config.aiEffort },
      // Если модель откажется отвечать, API сам попробует запасную модель
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      system: buildSystemPrompt(mode),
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
