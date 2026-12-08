import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, escapeHtml } from "../public/markdown.js";

test("абзацы, жирный, курсив, зачёркнутый и код в строке", () => {
  assert.equal(
    renderMarkdown("Привет, **мир** и *курсив* и ~~старое~~ и `код`"),
    "<p>Привет, <strong>мир</strong> и <em>курсив</em> и <del>старое</del> и <code>код</code></p>",
  );
  assert.equal(renderMarkdown("раз\nдва\n\nтри"), "<p>раз<br>два</p><p>три</p>");
});

test("умножение со звёздочками не превращается в курсив", () => {
  assert.equal(renderMarkdown("2 * 3 * 4"), "<p>2 * 3 * 4</p>");
});

test("snake_case не ломается", () => {
  assert.equal(renderMarkdown("поле user_name_id"), "<p>поле user_name_id</p>");
  assert.equal(renderMarkdown("файл __init__.py и my_file_name.txt"), "<p>файл __init__.py и my_file_name.txt</p>");
  assert.equal(renderMarkdown("2_3_4 и слово_ещё_слово"), "<p>2_3_4 и слово_ещё_слово</p>");
});

test("_курсив_ на границах слов", () => {
  assert.equal(renderMarkdown("это _важно_ знать"), "<p>это <em>важно</em> знать</p>");
  assert.equal(renderMarkdown("_(режим: coder)_"), "<p><em>(режим: coder)</em></p>");
  assert.equal(renderMarkdown("_курсив_, и _ещё курсив_."), "<p><em>курсив</em>, и <em>ещё курсив</em>.</p>");
});

test("заголовки, разделитель, цитата", () => {
  assert.equal(renderMarkdown("## Заголовок"), "<h2>Заголовок</h2>");
  assert.equal(renderMarkdown("---"), "<hr>");
  assert.equal(renderMarkdown("> цитата\n> ещё"), "<blockquote><p>цитата<br>ещё</p></blockquote>");
});

test("блок кода: язык, экранирование, кнопка копирования", () => {
  const html = renderMarkdown("```js\nif (a < b && c) { x = \"1\"; }\n```");
  assert.match(html, /<span class="code-lang">js<\/span>/);
  assert.match(html, /class="copy-code"/);
  assert.match(html, /<pre><code>if \(a &lt; b &amp;&amp; c\) \{ x = &quot;1&quot;; \}<\/code><\/pre>/);
});

test("разметка внутри блока кода не обрабатывается", () => {
  const html = renderMarkdown("```\n**не жирный** [x](https://a.b)\n```");
  assert.match(html, /<code>\*\*не жирный\*\* \[x\]\(https:\/\/a\.b\)<\/code>/);
});

test("незакрытый блок кода (ответ ещё печатается) всё равно показывается как код", () => {
  const html = renderMarkdown("Вот код:\n```python\nprint('hi')");
  assert.match(html, /<p>Вот код:<\/p>/);
  assert.match(html, /<code>print\(&#39;hi&#39;\)<\/code>/);
});

test("маркированный и нумерованный списки", () => {
  assert.equal(renderMarkdown("- один\n- два"), "<ul><li>один</li><li>два</li></ul>");
  assert.equal(renderMarkdown("1. a\n2. b"), "<ol><li>a</li><li>b</li></ol>");
  assert.equal(renderMarkdown("3. c\n4. d"), '<ol start="3"><li>c</li><li>d</li></ol>');
});

test("вложенный список", () => {
  assert.equal(
    renderMarkdown("- a\n  - b\n  - c\n- d"),
    "<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>",
  );
});

test("блок кода внутри пункта нумерованного списка остаётся блоком кода", () => {
  const html = renderMarkdown("1. Установите:\n   ```bash\n   npm i\n   ```\n2. Запустите");
  assert.match(html, /^<ol><li>Установите:<div class="code">/);
  assert.match(html, /<code>npm i<\/code>/);
  assert.match(html, /<\/div><\/li><li>Запустите<\/li><\/ol>$/);
});

test("таблица с выравниванием", () => {
  const html = renderMarkdown("| Имя | Цена |\n|:--|--:|\n| Чай | **5** |\n| Кофе | 7 |");
  assert.match(html, /<th style="text-align:left">Имя<\/th>/);
  assert.match(html, /<th style="text-align:right">Цена<\/th>/);
  assert.match(html, /<td style="text-align:right"><strong>5<\/strong><\/td>/);
  assert.equal((html.match(/<tr>/g) || []).length, 3);
});

test("строка с | без разделителя — обычный абзац", () => {
  assert.equal(renderMarkdown("a | b\n---"), "<p>a | b</p><hr>");
  assert.equal(renderMarkdown("выбор a | b"), "<p>выбор a | b</p>");
});

test("ссылки: markdown и голые URL, знаки препинания не попадают в адрес", () => {
  assert.equal(
    renderMarkdown("[сайт](https://example.com/a?x=1&y=2)"),
    '<p><a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer nofollow">сайт</a></p>',
  );
  assert.match(renderMarkdown("Смотри https://example.com/path."), /href="https:\/\/example\.com\/path"[^>]*>https:\/\/example\.com\/path<\/a>\.<\/p>$/);
  assert.match(renderMarkdown("(см. https://example.com)"), /^<p>\(см\. <a href="https:\/\/example\.com"/);
});

test("безопасность: HTML и опасные ссылки экранируются", () => {
  const evil = renderMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](data:text/html,hi)');
  assert.ok(!evil.includes("<script"));
  assert.ok(!evil.includes("<img"));
  assert.ok(!/href="javascript/i.test(evil));
  assert.ok(!/href="data:/i.test(evil));
  assert.match(evil, /&lt;script&gt;/);
});

test("безопасность: кавычки в URL и подписи не вырываются из атрибута", () => {
  const html = renderMarkdown('[a](https://x.com/"onmouseover="alert(1))');
  assert.match(html, /href="https:\/\/x\.com\/&quot;onmouseover=&quot;alert\(1"/);
  assert.ok(!html.includes('"onmouseover'));
  const html2 = renderMarkdown('```"><img src=x onerror=1>\ncode\n```');
  assert.ok(!html2.includes("<img"));
});

test("служебный символ заглушки в тексте не ломает вывод", () => {
  assert.equal(renderMarkdown("a\u0000b `c`"), "<p>ab <code>c</code></p>");
});

test("пустой и не строковый ввод", () => {
  assert.equal(renderMarkdown(""), "");
  assert.equal(renderMarkdown(null), "");
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});
