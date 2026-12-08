// Безопасный мини-Markdown для ответов ассистента.
// Весь текст экранируется до разметки, ссылки допускаются только http(s) — XSS через ответ модели невозможен.
// Модуль не зависит от DOM, поэтому его можно тестировать в Node.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s = "") => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const link = (url, labelHtml) =>
  `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${labelHtml}</a>`;

const emphasis = (s) =>
  s
    .replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>")
    // _курсив_ только на границах слов, чтобы не трогать snake_case и __init__
    .replace(/(?<![\p{L}\p{N}_*])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, "<em>$1</em>")
    .replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, "<del>$1</del>");

/** Разметка внутри строки: `код`, **жирный**, *курсив*, ~~зачёркнутый~~, [ссылки](https://…) и голые URL. */
function inline(raw) {
  // Готовый HTML прячем в заглушки, чтобы дальнейшая разметка его не портила
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;

  let s = String(raw).replace(/\u0000/g, "");
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    keep(link(url, emphasis(escapeHtml(label)))),
  );
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+?)(?=[.,;:!?)]*(?:\s|$))/g, (_, pre, url) =>
    pre + keep(link(url, escapeHtml(url))),
  );
  s = emphasis(escapeHtml(s)).replace(/\n/g, "<br>");

  // Заглушки могут быть вложенными (код внутри ссылки), поэтому подставляем, пока они есть
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[i]);
  return s;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^ {0,3}([-*_])(?: ?\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_RE = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const splitRow = (line) => {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/);
  return cells.map((c) => c.trim().replace(/\\\|/g, "|"));
};

/** Таблица: строка с `|`, а под ней разделитель `---|---` с тем же числом столбцов. */
const isTableStart = (lines, i) =>
  lines[i].includes("|") &&
  i + 1 < lines.length &&
  TABLE_SEP_RE.test(lines[i + 1]) &&
  splitRow(lines[i]).length === splitRow(lines[i + 1]).length;

/** Начинается ли на этой строке новый блок (тогда абзац заканчивается). */
const startsBlock = (lines, i) =>
  FENCE_RE.test(lines[i]) ||
  HEADING_RE.test(lines[i]) ||
  HR_RE.test(lines[i]) ||
  QUOTE_RE.test(lines[i]) ||
  LIST_RE.test(lines[i]) ||
  isTableStart(lines, i);

function codeBlock(lang, code) {
  const label = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : `<span class="code-lang"></span>`;
  return (
    `<div class="code"><div class="code-head">${label}` +
    `<button type="button" class="copy-code">Копировать</button></div>` +
    `<pre><code>${escapeHtml(code)}</code></pre></div>`
  );
}

function table(lines, i) {
  const head = splitRow(lines[i]);
  const aligns = splitRow(lines[i + 1]).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : "";
  });
  const cell = (tag, text, n) =>
    `<${tag}${aligns[n] ? ` style="text-align:${aligns[n]}"` : ""}>${inline(text)}</${tag}>`;
  let html = `<div class="table-wrap"><table><thead><tr>${head.map((c, n) => cell("th", c, n)).join("")}</tr></thead><tbody>`;
  i += 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
    const row = splitRow(lines[i]);
    html += `<tr>${head.map((_, n) => cell("td", row[n] ?? "", n)).join("")}</tr>`;
    i++;
  }
  return [`${html}</tbody></table></div>`, i];
}

function list(lines, i) {
  const first = lines[i].match(LIST_RE);
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items = [];

  while (i < lines.length) {
    const m = lines[i].match(LIST_RE);
    if (m && m[1].length < base + 2) {
      // Новый пункт того же списка. Всё, что отступом глубже, — его содержимое (вложенные списки, код)
      const contentIndent = m[1].length + m[2].length + 1;
      items.push({ body: [m[3]], loose: false, contentIndent });
      i++;
      continue;
    }
    const item = items.at(-1);
    if (!item) break;
    if (lines[i].trim() === "") {
      let j = i;
      while (j < lines.length && lines[j].trim() === "") j++;
      const next = lines[j];
      const continues = next !== undefined && (/^ {2,}\S/.test(next) || (LIST_RE.test(next) && next.match(LIST_RE)[1].length < base + 2));
      if (!continues) break;
      item.body.push("");
      item.loose = true;
      i++;
      continue;
    }
    if (/^ {2,}\S/.test(lines[i])) {
      item.body.push(lines[i].replace(new RegExp(`^ {1,${item.contentIndent}}`), ""));
      i++;
      continue;
    }
    break;
  }

  const tag = ordered ? "ol" : "ul";
  const attr = ordered && start !== 1 ? ` start="${start}"` : "";
  const html = items
    .map((item) => {
      let inner = renderMarkdown(item.body.join("\n"));
      // В «плотных» списках первый абзац не оборачиваем в <p>
      if (!item.loose) inner = inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
      return `<li>${inner}</li>`;
    })
    .join("");
  return [`<${tag}${attr}>${html}</${tag}>`, i];
}

export function renderMarkdown(src) {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "") {
      i++;
      continue;
    }

    const fence = line.match(FENCE_RE);
    if (fence) {
      const [, marker, lang] = fence;
      const close = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      const body = [];
      i++;
      // Незакрытый блок (ответ ещё печатается) тоже показываем как код
      while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(codeBlock(lang, body.join("\n")));
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) body.push(lines[i++].replace(/^ {0,3}> ?/, ""));
      out.push(`<blockquote>${renderMarkdown(body.join("\n"))}</blockquote>`);
      continue;
    }

    if (isTableStart(lines, i)) {
      const [html, next] = table(lines, i);
      out.push(html);
      i = next;
      continue;
    }

    if (LIST_RE.test(line)) {
      const [html, next] = list(lines, i);
      out.push(html);
      i = next;
      continue;
    }

    // Абзац: идём до пустой строки или начала другого блока
    const para = [line];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !startsBlock(lines, i)) para.push(lines[i++]);
    out.push(`<p>${inline(para.join("\n"))}</p>`);
  }

  return out.join("");
}
