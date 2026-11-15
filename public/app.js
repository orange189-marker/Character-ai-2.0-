// ---------- Утилиты ----------
const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const state = { user: null, appName: "Persona", chats: [] };

const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Безопасный мини-markdown: **жирный** и *действия/курсив*. */
const format = (text) =>
  esc(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");

const avatar = (c, size = "") =>
  `<div class="avatar ${size}" style="--c:${esc(c.color)}">${esc(c.avatar)}</div>`;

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
  go(`#/login?next=${encodeURIComponent(location.hash)}`);
  return true;
}

// ---------- Сайдбар ----------
async function refreshChats() {
  state.chats = state.user ? (await api("/api/chats")).chats : [];
  renderSidebar();
}

function renderSidebar() {
  const list = $("#chatList");
  const current = location.hash;
  if (!state.user) list.innerHTML = `<div class="empty-note">Войдите, чтобы сохранять чаты</div>`;
  else if (!state.chats.length) list.innerHTML = `<div class="empty-note">Пока нет чатов</div>`;
  else
    list.innerHTML = state.chats
      .map(
        (c) => `<a class="chat-item ${current === `#/chat/${c.id}` ? "active" : ""}" href="#/chat/${c.id}">
          ${avatar(c, "sm")}
          <div class="meta"><div class="name">${esc(c.name)}</div><div class="last">${esc(c.last_message || "")}</div></div>
        </a>`,
      )
      .join("");

  $("#account").innerHTML = state.user
    ? `<span class="user">👤 ${esc(state.user.username)}</span><button class="btn small" id="logoutBtn">Выйти</button>`
    : `<a class="btn small primary" href="#/login">Войти</a><a class="btn small" href="#/register">Регистрация</a>`;
  $("#logoutBtn")?.addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    state.user = null;
    await refreshChats();
    go("#/");
  });

  const section = current.split(/[/?]/)[1] || "";
  for (const a of document.querySelectorAll("[data-nav]")) {
    const nav = a.dataset.nav;
    a.classList.toggle("active", (nav === "explore" && section === "") || nav === section);
  }
}

// ---------- Страницы ----------
async function explorePage({ mine = false } = {}) {
  if (mine && needLogin()) return;
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  let search = params.get("q") || "";
  let category = params.get("category") || "";

  view.innerHTML = `<div class="page">
    <h1>${mine ? "Мои персонажи" : `Добро пожаловать в ${esc(state.appName)}`}</h1>
    <p class="sub">${mine ? "Персонажи, которых вы создали" : "Выберите персонажа и начните разговор — или создайте своего."}</p>
    <div class="toolbar">
      <input class="input" id="search" placeholder="Поиск персонажей…" value="${esc(search)}" />
      <a class="btn primary" href="#/create">✨ Создать</a>
    </div>
    <div class="chips" id="chips"></div>
    <div class="grid" id="grid"></div>
  </div>`;

  const load = async () => {
    const qs = new URLSearchParams({ q: search, category, ...(mine ? { mine: "1" } : {}) });
    const { characters, categories } = await api(`/api/characters?${qs}`);
    $("#chips").innerHTML = mine
      ? ""
      : ["", ...categories]
          .map((c) => `<button class="chip ${c === category ? "active" : ""}" data-cat="${esc(c)}">${esc(c || "Все")}</button>`)
          .join("");
    $("#grid").innerHTML = characters.length
      ? characters
          .map(
            (c) => `<a class="card" href="#/c/${c.id}">
              <div class="head">${avatar(c)}<div><div class="title">${esc(c.name)}</div>
                <div class="by">${c.author ? `@${esc(c.author)}` : esc(state.appName)}${c.is_public ? "" : " · 🔒 приватный"}</div></div></div>
              <div class="tagline">${esc(c.tagline)}</div>
              <div class="stats">💬 ${c.chat_count} · ${esc(c.category)}</div>
            </a>`,
          )
          .join("")
      : `<div class="empty-note">Ничего не найдено. <a href="#/create" style="color:var(--accent-2)">Создайте персонажа</a>!</div>`;
  };

  let timer;
  $("#search").addEventListener("input", (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      search = e.target.value.trim();
      load();
    }, 250);
  });
  $("#chips").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-cat]");
    if (!chip) return;
    category = chip.dataset.cat;
    load();
  });
  await load();
}

async function characterPage(id) {
  const { character: c } = await api(`/api/characters/${id}`);
  view.innerHTML = `<div class="page narrow profile">
    ${avatar(c, "lg")}
    <h1>${esc(c.name)}</h1>
    <p class="sub">${esc(c.tagline)}</p>
    <div class="row" style="justify-content:center">
      <button class="btn primary" id="startBtn">💬 Начать чат</button>
      ${c.editable ? `<a class="btn" href="#/edit/${c.id}">✏️ Изменить</a><button class="btn danger" id="delBtn">Удалить</button>` : ""}
    </div>
    <div class="greeting">${format(c.greeting)}</div>
    <p class="sub">Автор: ${c.author ? `@${esc(c.author)}` : esc(state.appName)} · ${esc(c.category)} · 💬 ${c.chat_count}</p>
  </div>`;

  $("#startBtn").addEventListener("click", async () => {
    if (needLogin()) return;
    const { chat } = await api("/api/chats", { method: "POST", body: { characterId: c.id } });
    await refreshChats();
    go(`#/chat/${chat.id}`);
  });
  $("#delBtn")?.addEventListener("click", async () => {
    if (!confirm(`Удалить персонажа «${c.name}» и все чаты с ним?`)) return;
    await api(`/api/characters/${c.id}`, { method: "DELETE" });
    await refreshChats();
    go("#/mine");
  });
}

async function editorPage(id) {
  if (needLogin()) return;
  const c = id
    ? (await api(`/api/characters/${id}`)).character
    : { name: "", avatar: "🙂", color: "#7c5cff", tagline: "", personality: "", greeting: "", example_dialogue: "", category: "Разное", is_public: 1 };

  view.innerHTML = `<div class="page narrow">
    <h1>${id ? "Редактировать персонажа" : "Новый персонаж"}</h1>
    <p class="sub">Чем подробнее описание, тем живее получится персонаж.</p>
    <form id="form">
      <div class="row">
        <div class="field" style="flex:0 0 90px"><label>Аватар</label><input class="input" name="avatar" maxlength="16" value="${esc(c.avatar)}" /></div>
        <div class="field" style="flex:0 0 90px"><label>Цвет</label><input class="input" type="color" name="color" value="${esc(c.color)}" style="height:44px;padding:4px" /></div>
        <div class="field" style="flex:1;min-width:200px"><label>Имя *</label><input class="input" name="name" maxlength="60" required value="${esc(c.name)}" /></div>
      </div>
      <div class="field"><label>Кратко</label><input class="input" name="tagline" maxlength="200" value="${esc(c.tagline)}" placeholder="Одна строка, которая видна в каталоге" /></div>
      <div class="field"><label>Характер и история</label>
        <textarea class="input" name="personality" maxlength="6000" rows="7" placeholder="Кто это? Как говорит? Что любит и ненавидит? Откуда он?">${esc(c.personality)}</textarea></div>
      <div class="field"><label>Первое сообщение *</label>
        <textarea class="input" name="greeting" maxlength="2000" required placeholder="С чего персонаж начнёт разговор">${esc(c.greeting)}</textarea>
        <div class="hint">Действия пишите между звёздочками: *улыбается*</div></div>
      <div class="field"><label>Пример диалога</label>
        <textarea class="input" name="example_dialogue" maxlength="4000" placeholder="Собеседник: …&#10;${esc(c.name || "Персонаж")}: …">${esc(c.example_dialogue)}</textarea></div>
      <div class="row">
        <div class="field" style="flex:1"><label>Категория</label><input class="input" name="category" maxlength="40" value="${esc(c.category)}" /></div>
        <div class="field" style="flex:1"><label>Видимость</label>
          <select class="input" name="is_public">
            <option value="1" ${c.is_public ? "selected" : ""}>🌍 Публичный</option>
            <option value="0" ${c.is_public ? "" : "selected"}>🔒 Только для меня</option>
          </select></div>
      </div>
      <div class="form-error" id="err"></div>
      <button class="btn primary" type="submit">${id ? "Сохранить" : "Создать персонажа"}</button>
    </form>
  </div>`;

  $("#form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    body.is_public = body.is_public === "1";
    try {
      const { character } = await api(id ? `/api/characters/${id}` : "/api/characters", {
        method: id ? "PUT" : "POST",
        body,
      });
      go(`#/c/${character.id}`);
    } catch (err) {
      $("#err").textContent = err.message;
    }
  });
}

function authPage(mode) {
  const next = new URLSearchParams(location.hash.split("?")[1] || "").get("next") || "#/";
  const isLogin = mode === "login";
  view.innerHTML = `<div class="page narrow" style="max-width:420px;padding-top:80px">
    <h1>${isLogin ? "Вход" : "Регистрация"}</h1>
    <p class="sub">${isLogin ? "С возвращением!" : `Создайте аккаунт в ${esc(state.appName)}`}</p>
    <form id="form">
      <div class="field"><label>Имя пользователя</label><input class="input" name="username" autocomplete="username" required /></div>
      <div class="field"><label>Пароль</label><input class="input" type="password" name="password" autocomplete="${isLogin ? "current-password" : "new-password"}" required /></div>
      <div class="form-error" id="err"></div>
      <button class="btn primary" type="submit" style="width:100%">${isLogin ? "Войти" : "Зарегистрироваться"}</button>
    </form>
    <p class="sub" style="margin-top:16px">${
      isLogin
        ? `Нет аккаунта? <a href="#/register?next=${encodeURIComponent(next)}" style="color:var(--accent-2)">Зарегистрируйтесь</a>`
        : `Уже есть аккаунт? <a href="#/login?next=${encodeURIComponent(next)}" style="color:var(--accent-2)">Войдите</a>`
    }</p>
  </div>`;
  $("#form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const { user } = await api(`/api/auth/${mode}`, { method: "POST", body: Object.fromEntries(new FormData(e.target)) });
      state.user = user;
      await refreshChats();
      go(next);
    } catch (err) {
      $("#err").textContent = err.message;
    }
  });
}

async function chatPage(id) {
  if (needLogin()) return;
  const { character: c, messages } = await api(`/api/chats/${id}`);
  let busy = false;

  view.innerHTML = `<div class="chat">
    <div class="chat-header">
      <a href="#/c/${c.id}">${avatar(c)}</a>
      <div class="info"><div style="font-weight:700">${esc(c.name)}</div><div class="tag">${esc(c.tagline)}</div></div>
      <button class="btn small" id="newChat" title="Начать заново">＋ Новый чат</button>
      <button class="btn small danger" id="delChat" title="Удалить чат">🗑</button>
    </div>
    <div class="messages" id="msgs"></div>
    <div class="composer">
      <form id="form">
        <textarea class="input" id="input" rows="1" placeholder="Ваше сообщение…" maxlength="8000"></textarea>
        <button class="btn primary" id="sendBtn" type="submit">➤</button>
      </form>
      <div class="disclaimer">Персонажи — это ИИ. Всё, что они говорят, — вымысел.</div>
    </div>
  </div>`;

  const msgsEl = $("#msgs");
  const input = $("#input");
  const scroll = () => (msgsEl.scrollTop = msgsEl.scrollHeight);

  const bubbleHtml = (m) => `<div class="msg ${m.role}">
      ${m.role === "assistant" ? avatar(c, "sm") : ""}
      <div class="bubble">${format(m.content)}</div>
    </div>`;

  const renderAll = () => {
    msgsEl.innerHTML = messages.map(bubbleHtml).join("");
    const canRegen = messages.length > 1 && messages.at(-1).role === "assistant";
    if (canRegen) msgsEl.insertAdjacentHTML("beforeend", `<div class="msg-actions"><button class="btn small" id="regen">↻ Другой ответ</button></div>`);
    $("#regen")?.addEventListener("click", () => {
      messages.pop();
      stream(`/api/chats/${id}/regenerate`);
    });
    scroll();
  };

  async function stream(url, body) {
    busy = true;
    $("#sendBtn").disabled = true;
    renderAll();
    $("#regen")?.remove();
    msgsEl.insertAdjacentHTML(
      "beforeend",
      `<div class="msg assistant">${avatar(c, "sm")}<div class="bubble typing" id="live"></div></div>`,
    );
    const live = $("#live");
    let text = "";
    scroll();

    const fail = (msg) => {
      live.classList.remove("typing");
      live.classList.add("error");
      live.textContent = msg;
      msgsEl.insertAdjacentHTML("beforeend", `<div class="msg-actions"><button class="btn small" id="retry">↻ Повторить</button></div>`);
      $("#retry").addEventListener("click", () => {
        if (!busy) stream(`/api/chats/${id}/regenerate`);
      });
      scroll();
    };

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Ошибка");
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let finished = false;
      while (!finished) {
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
            live.innerHTML = format(text);
            scroll();
          } else if (evt.type === "done") {
            messages.push(evt.message);
            finished = true;
          } else if (evt.type === "error") {
            fail(evt.error);
            finished = "error";
          }
        }
      }
      if (finished === true) renderAll();
      else if (!finished) fail("Соединение прервалось");
    } catch (err) {
      fail(err.message);
    } finally {
      busy = false;
      $("#sendBtn").disabled = false;
      refreshChats();
    }
  }

  $("#form").addEventListener("submit", (e) => {
    e.preventDefault();
    const content = input.value.trim();
    if (!content || busy) return;
    input.value = "";
    input.style.height = "";
    messages.push({ role: "user", content });
    stream(`/api/chats/${id}/messages`, { content });
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("#form").requestSubmit();
    }
  });
  input.addEventListener("input", () => {
    input.style.height = "";
    input.style.height = Math.min(input.scrollHeight, 200) + "px";
  });
  $("#newChat").addEventListener("click", async () => {
    const { chat } = await api("/api/chats", { method: "POST", body: { characterId: c.id } });
    await refreshChats();
    go(`#/chat/${chat.id}`);
  });
  $("#delChat").addEventListener("click", async () => {
    if (!confirm("Удалить этот чат?")) return;
    await api(`/api/chats/${id}`, { method: "DELETE" });
    await refreshChats();
    go(`#/c/${c.id}`);
  });

  renderAll();
  input.focus();
}

// ---------- Роутер ----------
async function render() {
  const [path] = location.hash.slice(1).split("?");
  const parts = (path || "/").split("/").filter(Boolean);
  $("#sidebar").classList.remove("open");
  renderSidebar();
  try {
    switch (parts[0]) {
      case undefined: return await explorePage();
      case "mine": return await explorePage({ mine: true });
      case "c": return await characterPage(parts[1]);
      case "chat": return await chatPage(parts[1]);
      case "create": return await editorPage();
      case "edit": return await editorPage(parts[1]);
      case "login": return authPage("login");
      case "register": return authPage("register");
      default: go("#/");
    }
  } catch (err) {
    if (err.status === 401) return go(`#/login?next=${encodeURIComponent(location.hash)}`);
    view.innerHTML = `<div class="page narrow"><h1>Упс</h1><p class="sub">${esc(err.message)}</p><a class="btn" href="#/">На главную</a></div>`;
  }
}

$("#menuBtn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
window.addEventListener("hashchange", render);

(async () => {
  const [{ appName }, { user }] = await Promise.all([api("/api/config"), api("/api/auth/me")]);
  state.appName = appName;
  state.user = user;
  document.title = appName;
  for (const el of document.querySelectorAll("[data-app-name]")) el.textContent = appName;
  await refreshChats();
  render();
})();
