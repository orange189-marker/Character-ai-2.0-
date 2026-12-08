import { renderMarkdown, escapeHtml as esc } from "./markdown.js";

// ---------- Утилиты ----------
const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const state = {
  user: null,
  appName: "Aurora AI",
  modes: [],
  maxMessageLength: 20000,
  conversations: [],
  search: "",
  mode: "general", // режим для нового чата
  draft: "", // текст, который не успели отправить из-за входа в аккаунт
  pending: null, // первое сообщение нового чата: { id, content }
};
let navId = 0; // номер текущей навигации — защищает от устаревших асинхронных отрисовок

const modeOf = (id) => state.modes.find((m) => m.id === id) ?? state.modes[0] ?? { id, icon: "✨", name: "", description: "", suggestions: [] };

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Ошибка"), { status: res.status });
  return data;
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function needLogin() {
  if (state.user) return false;
  go(`#/login?next=${encodeURIComponent(location.hash || "#/")}`);
  return true;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

function flash(button, text) {
  const old = button.textContent;
  button.textContent = text;
  setTimeout(() => (button.textContent = old), 1500);
}

// ---------- Сайдбар ----------
async function refreshConversations() {
  try {
    state.conversations = state.user
      ? (await api(`/api/conversations${state.search ? `?q=${encodeURIComponent(state.search)}` : ""}`)).conversations
      : [];
  } catch {
    state.conversations = [];
  }
  renderSidebar();
}

function dayGroup(ts) {
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ts))) / 86400000);
  if (days <= 0) return "Сегодня";
  if (days === 1) return "Вчера";
  if (days <= 7) return "Последние 7 дней";
  return "Ранее";
}

function renderSidebar() {
  const list = $("#chatList");
  const current = location.hash;
  $("#chatSearch").hidden = !state.user;

  if (!state.user) {
    list.innerHTML = `<div class="empty-note">Войдите, чтобы сохранять историю чатов</div>`;
  } else if (!state.conversations.length) {
    list.innerHTML = `<div class="empty-note">${state.search ? "Ничего не найдено" : "Пока нет чатов"}</div>`;
  } else {
    let html = "";
    let group = "";
    for (const c of state.conversations) {
      const g = dayGroup(c.updated_at);
      if (g !== group) html += `<div class="group-title">${g}</div>`;
      group = g;
      html += `<a class="chat-item ${current === `#/c/${c.id}` ? "active" : ""}" href="#/c/${c.id}" title="${esc(c.title)}">
        <span class="icon">${esc(modeOf(c.mode).icon)}</span><span class="name">${esc(c.title)}</span></a>`;
    }
    list.innerHTML = html;
  }

  $("#account").innerHTML = state.user
    ? `<span class="user">👤 ${esc(state.user.username)}</span><button class="btn small" id="logoutBtn">Выйти</button>`
    : `<a class="btn small primary" href="#/login">Войти</a><a class="btn small" href="#/register">Регистрация</a>`;
  $("#logoutBtn")?.addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    state.user = null;
    state.search = "";
    $("#chatSearch").value = "";
    await refreshConversations();
    go("#/");
  });
}

// ---------- Поле ввода (общее для главной и чата) ----------
function composerHtml(placeholder) {
  return `<div class="composer">
    <form id="form">
      <textarea class="input" id="input" rows="1" maxlength="${state.maxMessageLength}" placeholder="${esc(placeholder)}" aria-label="Сообщение"></textarea>
      <button class="btn primary" id="sendBtn" type="submit" aria-label="Отправить">➤</button>
      <button class="btn" id="stopBtn" type="button" aria-label="Остановить" title="Остановить" hidden>■</button>
    </form>
    <div class="disclaimer">${esc(state.appName)} может ошибаться. Проверяйте важную информацию.</div>
  </div>`;
}

/** Подключает поведение к поле ввода: Enter — отправить, Shift+Enter — перенос, авто-высота. */
function wireComposer(onSend, onStop) {
  const input = $("#input");
  const form = $("#form");
  let busy = false;
  const grow = () => {
    input.style.height = "";
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const content = input.value.trim();
    // Пока идёт ответ, можно набирать следующее сообщение, но отправить его нельзя
    if (!content || busy) return;
    input.value = "";
    grow();
    onSend(content);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  input.addEventListener("input", grow);
  $("#stopBtn").addEventListener("click", () => onStop?.());
  return {
    input,
    setBusy(value) {
      busy = value;
      $("#sendBtn").hidden = busy;
      $("#stopBtn").hidden = !busy || !onStop;
      // Возвращаем фокус в поле, только если пользователь не перешёл к чему-то другому
      if (!busy && (document.activeElement === document.body || !document.activeElement)) input.focus();
    },
  };
}

// ---------- Главная: новый чат ----------
function homePage() {
  const mode = () => modeOf(state.mode);
  view.innerHTML = `<div class="home">
    <div class="home-inner">
      <div class="orb hero-orb" aria-hidden="true"></div>
      <h1 class="hero">Чем могу помочь?</h1>
      <p class="sub">${esc(state.appName)} — ассистент для вопросов, текстов, кода, учёбы и переводов. Выберите режим и начните разговор.</p>
      <div class="modes" id="modes" role="group" aria-label="Режим"></div>
      <div class="mode-desc" id="modeDesc"></div>
      <div class="suggestions" id="suggestions"></div>
    </div>
    ${composerHtml("Напишите сообщение…")}
  </div>`;

  const paintMode = () => {
    $("#modes").innerHTML = state.modes
      .map((m) => `<button type="button" class="mode-chip ${m.id === state.mode ? "active" : ""}" data-mode="${esc(m.id)}" aria-pressed="${m.id === state.mode}">${esc(m.icon)} ${esc(m.name)}</button>`)
      .join("");
    $("#modeDesc").textContent = mode().description;
    $("#suggestions").innerHTML = mode()
      .suggestions.map((s) => `<button type="button" class="suggestion">${esc(s)}</button>`)
      .join("");
  };
  paintMode();

  const start = async (content) => {
    if (!state.user) {
      state.draft = content;
      return go(`#/login?next=${encodeURIComponent("#/")}`);
    }
    composer.setBusy(true);
    try {
      const { conversation } = await api("/api/conversations", { method: "POST", body: { mode: state.mode } });
      state.pending = { id: conversation.id, content };
      await refreshConversations();
      go(`#/c/${conversation.id}`);
    } catch (err) {
      composer.setBusy(false);
      composer.input.value = content;
      alert(err.message);
    }
  };
  const composer = wireComposer(start);
  if (state.draft) {
    composer.input.value = state.draft;
    state.draft = "";
  }

  $("#modes").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-mode]");
    if (!chip) return;
    state.mode = chip.dataset.mode;
    paintMode();
  });
  $("#suggestions").addEventListener("click", (e) => {
    const s = e.target.closest(".suggestion");
    if (s) start(s.textContent);
  });
  composer.input.focus();
}

// ---------- Чат ----------
async function chatPage(id) {
  if (needLogin()) return;
  const nav = navId;
  const { conversation: conv, messages } = await api(`/api/conversations/${id}`);
  if (nav !== navId) return;

  view.innerHTML = `<div class="chat">
    <div class="chat-header">
      <input class="title-input" id="titleInput" maxlength="80" value="${esc(conv.title)}" aria-label="Название чата" title="Нажмите, чтобы переименовать" />
      <select class="input mode-select" id="modeSelect" aria-label="Режим">
        ${state.modes.map((m) => `<option value="${esc(m.id)}" ${m.id === conv.mode ? "selected" : ""}>${esc(m.icon)} ${esc(m.name)}</option>`).join("")}
      </select>
      <button class="btn small danger" id="delBtn" title="Удалить чат" aria-label="Удалить чат">🗑</button>
    </div>
    <div class="messages" id="msgs"><div class="thread" id="thread"></div></div>
    ${composerHtml("Напишите сообщение…")}
  </div>`;

  const msgsEl = $("#msgs");
  const thread = $("#thread");
  const titleInput = $("#titleInput");
  let busy = false;
  let abortCtl = null;

  const nearBottom = () => msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 120;
  const scrollDown = () => {
    msgsEl.scrollTop = msgsEl.scrollHeight;
  };

  const messageHtml = (m, i) => {
    if (m.role === "user") return `<div class="msg user"><div class="bubble">${esc(m.content)}</div></div>`;
    const isLast = i === messages.length - 1;
    return `<div class="msg assistant"><div class="orb" aria-hidden="true"></div><div class="body">
      <div class="md">${renderMarkdown(m.content)}</div>
      <div class="actions">
        <button class="btn small ghost" data-act="copy" data-i="${i}">Копировать</button>
        ${isLast ? `<button class="btn small ghost" data-act="regen">↻ Другой ответ</button>` : ""}
      </div></div></div>`;
  };

  const renderAll = ({ notice = "" } = {}) => {
    thread.innerHTML =
      messages.map(messageHtml).join("") +
      (notice ? `<div class="notice">${esc(notice)}</div>` : "");
    scrollDown();
  };

  // Повторить, если последний ответ не получен (последним в чате осталось сообщение пользователя)
  const needsRetry = () => messages.at(-1)?.role === "user";

  // replaced — ответ, который заменяет перегенерация: если её остановили, не дождавшись текста, возвращаем его
  async function stream(url, body, replaced = null) {
    busy = true;
    composer.setBusy(true);
    abortCtl = new AbortController();
    renderAll();
    thread.insertAdjacentHTML(
      "beforeend",
      `<div class="msg assistant" id="live"><div class="orb pulse" aria-hidden="true"></div><div class="body"><div class="md"><span class="dots"></span></div></div></div>`,
    );
    const live = $("#live");
    const liveMd = $(".md", live);
    scrollDown();

    let text = "";
    let frame = 0;
    const paint = () => {
      frame = 0;
      const stick = nearBottom();
      liveMd.innerHTML = renderMarkdown(text);
      if (stick) scrollDown();
    };

    const fail = (message) => {
      cancelAnimationFrame(frame);
      live.querySelector(".orb").classList.remove("pulse");
      live.querySelector(".body").innerHTML = `${text ? `<div class="md">${renderMarkdown(text)}</div>` : ""}
        <div class="msg-error"><span>${esc(message)}</span><button class="btn small" id="retryBtn">↻ Повторить</button></div>`;
      $("#retryBtn").addEventListener("click", () => {
        if (!busy) retry();
      });
      scrollDown();
    };

    let outcome = "network"; // done | error | aborted | network
    let notice = "";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
        signal: abortCtl.signal,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error(data.error || "Ошибка"), { status: res.status });
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      read: for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!line.startsWith("data: ")) continue;
          const evt = JSON.parse(line.slice(6));
          if (evt.type === "delta") {
            text += evt.text;
            if (!frame) frame = requestAnimationFrame(paint);
          } else if (evt.type === "done") {
            messages.push(evt.message);
            if (document.activeElement !== titleInput) titleInput.value = evt.title;
            if (evt.truncated) notice = "Ответ обрезан: достигнут предел длины. Напишите «продолжи», чтобы получить остальное.";
            outcome = "done";
            break read;
          } else if (evt.type === "stopped") {
            // Остановили до первого символа — ничего не сохранено, возвращаем прежний ответ (если это перегенерация)
            outcome = "aborted";
            if (replaced) messages.push(replaced);
            break read;
          } else if (evt.type === "error") {
            outcome = "error";
            fail(evt.error);
            break read;
          }
        }
      }
    } catch (err) {
      if (err.name === "AbortError") {
        // Запасной путь: сервер не ответил на «Стоп», пришлось оборвать соединение.
        // Он сохранит то, что успел сгенерировать, а мы показываем то, что успели получить.
        outcome = "aborted";
        if (text.trim()) messages.push({ role: "assistant", content: text });
        else if (replaced) messages.push(replaced);
      } else if (err.status === 401) {
        return go(`#/login?next=${encodeURIComponent(location.hash)}`);
      } else {
        outcome = "error";
        fail(err.message === "Failed to fetch" ? "Нет соединения с сервером" : err.message);
      }
    } finally {
      cancelAnimationFrame(frame);
      busy = false;
      abortCtl = null;
      if (navId === nav) composer.setBusy(false);
    }

    if (outcome === "network") fail("Соединение прервалось");
    else if (outcome === "done" || outcome === "aborted") renderAll({ notice });
    refreshConversations();
  }

  const send = (content) => {
    messages.push({ role: "user", content });
    return stream(`/api/conversations/${id}/messages`, { content });
  };
  const regenerate = () => {
    const replaced = messages.at(-1)?.role === "assistant" ? messages.pop() : null;
    return stream(`/api/conversations/${id}/regenerate`, undefined, replaced);
  };
  const retry = regenerate;

  // «Стоп»: просим сервер остановить генерацию — он завершит поток событием с сохранённым текстом
  const stop = async () => {
    const ctl = abortCtl;
    try {
      await api(`/api/conversations/${id}/stop`, { method: "POST" });
    } catch {
      return ctl?.abort();
    }
    setTimeout(() => {
      if (abortCtl === ctl) ctl?.abort(); // сервер не завершил поток — обрываем соединение сами
    }, 4000);
  };
  const composer = wireComposer(send, stop);

  // Копирование и «Другой ответ» (делегирование событий)
  thread.addEventListener("click", async (e) => {
    const codeBtn = e.target.closest(".copy-code");
    if (codeBtn) {
      await copyText($("code", codeBtn.closest(".code")).textContent);
      return flash(codeBtn, "Скопировано");
    }
    const act = e.target.closest("[data-act]");
    if (!act) return;
    if (act.dataset.act === "copy") {
      await copyText(messages[Number(act.dataset.i)].content);
      flash(act, "Скопировано");
    } else if (act.dataset.act === "regen" && !busy) {
      regenerate();
    }
  });

  // Переименование: по Enter или потере фокуса
  const saveTitle = async () => {
    const title = titleInput.value.trim();
    if (!title || title === conv.title) {
      titleInput.value = conv.title;
      return;
    }
    try {
      conv.title = (await api(`/api/conversations/${id}`, { method: "PATCH", body: { title } })).conversation.title;
      titleInput.value = conv.title;
      refreshConversations();
    } catch (err) {
      titleInput.value = conv.title;
      alert(err.message);
    }
  };
  titleInput.addEventListener("change", saveTitle);
  titleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") titleInput.blur();
    if (e.key === "Escape") {
      titleInput.value = conv.title;
      titleInput.blur();
    }
  });

  $("#modeSelect").addEventListener("change", async (e) => {
    try {
      conv.mode = (await api(`/api/conversations/${id}`, { method: "PATCH", body: { mode: e.target.value } })).conversation.mode;
      refreshConversations();
    } catch (err) {
      e.target.value = conv.mode;
      alert(err.message);
    }
  });

  $("#delBtn").addEventListener("click", async () => {
    if (!confirm("Удалить этот чат? Это нельзя отменить.")) return;
    await api(`/api/conversations/${id}`, { method: "DELETE" });
    await refreshConversations();
    go("#/");
  });

  renderAll();
  if (state.pending?.id === conv.id) {
    const { content } = state.pending;
    state.pending = null;
    send(content);
  } else if (needsRetry()) {
    // Ответ на последний вопрос не был получен (например, закрыли вкладку) — предлагаем повторить
    thread.insertAdjacentHTML(
      "beforeend",
      `<div class="msg-error"><span>На последнее сообщение нет ответа.</span><button class="btn small" id="retryBtn">↻ Получить ответ</button></div>`,
    );
    $("#retryBtn").addEventListener("click", () => {
      $("#retryBtn").closest(".msg-error").remove();
      retry();
    });
    composer.input.focus();
  } else {
    composer.input.focus();
  }
}

// ---------- Вход и регистрация ----------
function authPage(mode) {
  const next = new URLSearchParams(location.hash.split("?")[1] || "").get("next") || "#/";
  const isLogin = mode === "login";
  view.innerHTML = `<div class="page">
    <h1>${isLogin ? "Вход" : "Регистрация"}</h1>
    <p class="sub">${isLogin ? `С возвращением в ${esc(state.appName)}!` : `Создайте аккаунт в ${esc(state.appName)}, чтобы сохранять чаты.`}</p>
    <form id="form">
      <div class="field"><label for="u">Имя пользователя</label><input class="input" id="u" name="username" autocomplete="username" required /></div>
      <div class="field"><label for="p">Пароль</label><input class="input" id="p" type="password" name="password" autocomplete="${isLogin ? "current-password" : "new-password"}" minlength="${isLogin ? 1 : 8}" required />
        ${isLogin ? "" : `<div class="sub" style="margin:4px 0 0;font-size:13px">Не короче 8 символов</div>`}</div>
      <div class="form-error" id="err" role="alert"></div>
      <button class="btn primary" type="submit" style="width:100%">${isLogin ? "Войти" : "Зарегистрироваться"}</button>
    </form>
    <p class="sub" style="margin-top:16px">${
      isLogin
        ? `Нет аккаунта? <a href="#/register?next=${encodeURIComponent(next)}">Зарегистрируйтесь</a>`
        : `Уже есть аккаунт? <a href="#/login?next=${encodeURIComponent(next)}">Войдите</a>`
    }</p>
  </div>`;
  $("#u").focus();
  $("#form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const { user } = await api(`/api/auth/${mode}`, { method: "POST", body: Object.fromEntries(new FormData(e.target)) });
      state.user = user;
      await refreshConversations();
      go(next.startsWith("#/") ? next : "#/");
    } catch (err) {
      $("#err").textContent = err.message;
    }
  });
}

// ---------- Роутер ----------
async function render() {
  const nav = ++navId;
  const [path] = location.hash.slice(1).split("?");
  const parts = (path || "/").split("/").filter(Boolean);
  closeSidebar();
  renderSidebar();
  try {
    switch (parts[0]) {
      case undefined: return homePage();
      case "c": return await chatPage(parts[1]);
      case "login": return authPage("login");
      case "register": return authPage("register");
      default: return go("#/");
    }
  } catch (err) {
    if (nav !== navId) return;
    if (err.status === 401) return go(`#/login?next=${encodeURIComponent(location.hash)}`);
    view.innerHTML = `<div class="page"><h1>Упс</h1><p class="sub">${esc(err.status === 404 ? "Такого чата нет" : err.message)}</p><a class="btn" href="#/">На главную</a></div>`;
  }
}

function closeSidebar() {
  $("#sidebar").classList.remove("open");
  $("#backdrop").classList.remove("show");
}
$("#menuBtn").addEventListener("click", () => {
  const open = $("#sidebar").classList.toggle("open");
  $("#backdrop").classList.toggle("show", open);
});
$("#backdrop").addEventListener("click", closeSidebar);
window.addEventListener("hashchange", render);

let searchTimer;
$("#chatSearch").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value.trim();
    refreshConversations();
  }, 250);
});

(async () => {
  const [config, { user }] = await Promise.all([api("/api/config"), api("/api/auth/me")]);
  state.appName = config.appName;
  state.modes = config.modes;
  state.maxMessageLength = config.maxMessageLength;
  state.user = user;
  document.title = config.appName;
  for (const el of document.querySelectorAll("[data-app-name]")) el.textContent = config.appName;
  await refreshConversations();
  render();
})();
