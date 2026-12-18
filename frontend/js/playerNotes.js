// ============================================================
// frontend/js/playerNotes.js
// Заметки игрока внутри кабинета
// - загрузка / сохранение
// - local fallback
// - autosave
// - preview rich-text
// - блок сообщения / заметки от ГМа
// - игрок видит обе зоны
// - игрок редактирует только свои заметки
// - ГМ редактирует и свои заметки для игрока, и заметки игрока
// - пишет события в history.js
// ============================================================

import {
  apiGet,
  apiWrite as sharedApiWrite,
  buildUserScopedStorageKey,
  escapeHtml,
  formatTime,
  getCurrentRole,
  getEl,
  normalizeRole,
  safeText,
  showToast,
  trimText,
  tryParseJson,
} from "./shared.js";

// ------------------------------------------------------------
// 🌐 STATE
// ------------------------------------------------------------
const PLAYER_NOTES_STATE = {
  role: "player",
  loaded: false,
  source: "empty",

  notesRaw: "",
  notesText: "",
  gmOverlayRaw: "",
  gmOverlayText: "",

  autosaveTimer: null,
  isSaving: false,
  lastSavedAt: null,
  lastSavedSnapshot: "",
};

const NOTES_QUICK_TEMPLATES = [
  {
    key: "quest",
    icon: "🎯",
    label: "Квест",
    text: "🎯 Квест / цель\n- Кто выдал:\n- Что нужно сделать:\n- Где искать:\n- Награда / риск:\n",
  },
  {
    key: "npc",
    icon: "👤",
    label: "NPC",
    text: "👤 NPC\n- Имя:\n- Где встретили:\n- Что хочет:\n- Чем полезен / опасен:\n",
  },
  {
    key: "clue",
    icon: "🔎",
    label: "Улика",
    text: "🔎 Улика\n- Что нашли:\n- К чему относится:\n- Кто может знать больше:\n",
  },
  {
    key: "place",
    icon: "🗺️",
    label: "Место",
    text: "🗺️ Локация\n- Где находится:\n- Что важно:\n- Связанные NPC / квесты:\n",
  },
  {
    key: "todo",
    icon: "✅",
    label: "План",
    text: "✅ План партии\n- Срочно:\n- Потом:\n- Проверить у ГМа / NPC:\n",
  },
];

// ------------------------------------------------------------
// 🧰 HELPERS
// ------------------------------------------------------------
async function apiWrite(urls, body, methods = ["POST", "PUT", "PATCH"]) {
  const result = await sharedApiWrite(urls, body, methods);
  if (result === null) {
    throw new Error("Failed to save notes");
  }
  return result;
}

function getLocalStorageKey() {
  return buildUserScopedStorageKey("playerNotes:");
}

function saveLocalState(payload) {
  try {
    localStorage.setItem(getLocalStorageKey(), JSON.stringify(payload));
  } catch (_) {}
}

function loadLocalState() {
  try {
    const raw = localStorage.getItem(getLocalStorageKey());
    if (!raw) return null;
    return tryParseJson(raw);
  } catch {
    return null;
  }
}

function snapshotState() {
  return JSON.stringify({
    notesRaw: PLAYER_NOTES_STATE.notesRaw,
    gmOverlayRaw: PLAYER_NOTES_STATE.gmOverlayRaw,
  });
}

function emitNotesHistory(event) {
  const detail = {
    scope: "notes",
    created_at: new Date().toISOString(),
    ...event,
  };

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:history:add", {
        detail,
      })
    );
  } catch (_) {}

  try {
    if (window.historyModule?.appendHistoryEntry) {
      window.historyModule.appendHistoryEntry(detail, {
        rerender: false,
        persistLocal: true,
        prepend: true,
      });
    }
  } catch (_) {}
}

// ------------------------------------------------------------
// 📝 RICH TEXT PARSING
// ------------------------------------------------------------
function parseTipTapDoc(value) {
  if (!value) return null;

  if (
    typeof value === "object" &&
    value?.type === "doc" &&
    Array.isArray(value?.content)
  ) {
    return value;
  }

  if (
    typeof value === "object" &&
    value?.data?.type === "doc" &&
    Array.isArray(value?.data?.content)
  ) {
    return value.data;
  }

  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed) return parseTipTapDoc(parsed);
  }

  return null;
}

function docToPlainText(value) {
  if (!value) return "";

  if (typeof value === "string") return value;

  const doc = parseTipTapDoc(value);
  if (!doc) return safeText(value, "");

  const collect = (nodes = []) =>
    nodes
      .map((node) => {
        if (!node) return "";

        if (node.type === "text") return node.text || "";
        if (node.type === "hardBreak") return "\n";

        const inner = collect(node.content || []);
        if (
          node.type === "paragraph" ||
          node.type === "heading" ||
          node.type === "listItem" ||
          node.type === "blockquote"
        ) {
          return `${inner}\n`;
        }

        return inner;
      })
      .join("");

  return collect(doc.content || []).replace(/\n{3,}/g, "\n\n").trim();
}

function renderInline(nodes = []) {
  return (nodes || [])
    .map((node) => {
      if (!node) return "";

      if (node.type === "text") {
        let text = escapeHtml(node.text || "");
        const marks = Array.isArray(node.marks) ? node.marks : [];

        marks.forEach((mark) => {
          const type = mark?.type;
          if (type === "bold") text = `<strong>${text}</strong>`;
          else if (type === "italic") text = `<em>${text}</em>`;
          else if (type === "underline") text = `<u>${text}</u>`;
          else if (type === "strike") text = `<s>${text}</s>`;
          else if (type === "link") {
            const href = escapeHtml(mark?.attrs?.href || "#");
            text = `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;
          }
        });

        return text;
      }

      if (node.type === "hardBreak") return "<br />";

      return renderNode(node);
    })
    .join("");
}

function renderNode(node) {
  if (!node || typeof node !== "object") return "";

  if (node.type === "paragraph") {
    return `<p>${renderInline(node.content || []) || "&nbsp;"}</p>`;
  }

  if (node.type === "bulletList") {
    return `<ul>${(node.content || []).map(renderNode).join("")}</ul>`;
  }

  if (node.type === "orderedList") {
    const start = node.attrs?.start ? ` start="${Number(node.attrs.start)}"` : "";
    return `<ol${start}>${(node.content || []).map(renderNode).join("")}</ol>`;
  }

  if (node.type === "listItem") {
    return `<li>${(node.content || []).map(renderNode).join("")}</li>`;
  }

  if (node.type === "heading") {
    const level = Math.min(Math.max(Number(node.attrs?.level || 3), 1), 6);
    return `<h${level}>${renderInline(node.content || [])}</h${level}>`;
  }

  if (node.type === "blockquote") {
    return `<blockquote>${(node.content || []).map(renderNode).join("")}</blockquote>`;
  }

  if (node.type === "text") {
    return renderInline([node]);
  }

  return (node.content || []).map(renderNode).join("");
}

function renderRichText(value, fallback = "—") {
  const doc = parseTipTapDoc(value);

  if (!doc) {
    const text = safeText(value, fallback);
    return `<p>${escapeHtml(text)}</p>`;
  }

  return (doc.content || []).map(renderNode).join("") || `<p>${escapeHtml(fallback)}</p>`;
}

// ------------------------------------------------------------
// 📥 LOAD
// ------------------------------------------------------------
function tryLoadFromWindow() {
  const candidates = [
    window.__PLAYER_NOTES__,
    window.__playerNotes,
    window.__NOTES_DATA__,
    window.__notesData,
  ];

  for (const candidate of candidates) {
    if (candidate) return candidate;
  }

  return null;
}

function normalizeLoadedData(data) {
  const notesRaw =
    data?.notes ??
    data?.player_notes ??
    data?.text ??
    data?.content ??
    "";

  const gmOverlayRaw =
    data?.gm_notes ??
    data?.gm_overlay ??
    data?.gmMessage ??
    "";

  return {
    notesRaw,
    notesText: docToPlainText(notesRaw),
    gmOverlayRaw,
    gmOverlayText: docToPlainText(gmOverlayRaw),
  };
}

export async function loadPlayerNotes() {
  PLAYER_NOTES_STATE.role = getCurrentRole();

  let data = await apiGet("/player/notes");
  let source = "api";

  if (!data) {
    data = tryLoadFromWindow();
    source = "window";
  }

  if (!data) {
    const localState = loadLocalState();

    if (localState) {
      PLAYER_NOTES_STATE.notesRaw = localState.notesRaw ?? localState.notes ?? "";
      PLAYER_NOTES_STATE.notesText =
        localState.notesText ?? docToPlainText(PLAYER_NOTES_STATE.notesRaw);
      PLAYER_NOTES_STATE.gmOverlayRaw = localState.gmOverlayRaw ?? "";
      PLAYER_NOTES_STATE.gmOverlayText =
        localState.gmOverlayText ?? docToPlainText(PLAYER_NOTES_STATE.gmOverlayRaw);
      PLAYER_NOTES_STATE.loaded = true;
      PLAYER_NOTES_STATE.source = "local";
      PLAYER_NOTES_STATE.lastSavedSnapshot = snapshotState();
      renderNotes();
      return PLAYER_NOTES_STATE.notesText;
    }

    PLAYER_NOTES_STATE.notesRaw = "";
    PLAYER_NOTES_STATE.notesText = "";
    PLAYER_NOTES_STATE.gmOverlayRaw = "";
    PLAYER_NOTES_STATE.gmOverlayText = "";
    PLAYER_NOTES_STATE.loaded = true;
    PLAYER_NOTES_STATE.source = "empty";
    PLAYER_NOTES_STATE.lastSavedSnapshot = snapshotState();
    renderNotes();
    return "";
  }

  const normalized = normalizeLoadedData(data);

  PLAYER_NOTES_STATE.notesRaw = normalized.notesRaw;
  PLAYER_NOTES_STATE.notesText = normalized.notesText;
  PLAYER_NOTES_STATE.gmOverlayRaw = normalized.gmOverlayRaw;
  PLAYER_NOTES_STATE.gmOverlayText = normalized.gmOverlayText;
  PLAYER_NOTES_STATE.loaded = true;
  PLAYER_NOTES_STATE.source = source;
  PLAYER_NOTES_STATE.lastSavedSnapshot = snapshotState();

  saveLocalState({
    notesRaw: PLAYER_NOTES_STATE.notesRaw,
    notesText: PLAYER_NOTES_STATE.notesText,
    gmOverlayRaw: PLAYER_NOTES_STATE.gmOverlayRaw,
    gmOverlayText: PLAYER_NOTES_STATE.gmOverlayText,
  });

  renderNotes();
  return PLAYER_NOTES_STATE.notesText;
}

// ------------------------------------------------------------
// 🧱 STATE SYNC
// ------------------------------------------------------------
function readNotesFromInputs() {
  const notesArea = getEl("playerNotesTextarea");
  const gmArea = getEl("gmOverlayTextarea");

  PLAYER_NOTES_STATE.notesRaw = safeText(notesArea?.value, "");
  PLAYER_NOTES_STATE.notesText = docToPlainText(PLAYER_NOTES_STATE.notesRaw);

  if (PLAYER_NOTES_STATE.role === "gm") {
    PLAYER_NOTES_STATE.gmOverlayRaw = safeText(gmArea?.value, "");
    PLAYER_NOTES_STATE.gmOverlayText = docToPlainText(PLAYER_NOTES_STATE.gmOverlayRaw);
  }
}

function updateInputValuesFromState() {
  const notesArea = getEl("playerNotesTextarea");
  const gmArea = getEl("gmOverlayTextarea");

  if (notesArea) {
    notesArea.value = safeText(PLAYER_NOTES_STATE.notesText || PLAYER_NOTES_STATE.notesRaw, "");
  }

  if (gmArea) {
    gmArea.value = safeText(PLAYER_NOTES_STATE.gmOverlayText || PLAYER_NOTES_STATE.gmOverlayRaw, "");
  }
}

function insertTextIntoTextarea(textarea, insertText) {
  if (!textarea || !insertText) return;

  const currentValue = textarea.value || "";
  const start = textarea.selectionStart ?? currentValue.length;
  const end = textarea.selectionEnd ?? currentValue.length;
  const before = currentValue.slice(0, start);
  const after = currentValue.slice(end);
  const needsLeadingBreak = before && !before.endsWith("\n") ? "\n\n" : "";
  const needsTrailingBreak = after && !after.startsWith("\n") ? "\n\n" : "";

  const nextValue = `${before}${needsLeadingBreak}${insertText}${needsTrailingBreak}${after}`;
  const nextCaret = before.length + needsLeadingBreak.length + insertText.length;

  textarea.value = nextValue;
  try {
    textarea.setSelectionRange(nextCaret, nextCaret);
  } catch (_) {}

  textarea.focus({ preventScroll: true });
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function persistLocalSnapshot() {
  saveLocalState({
    notesRaw: PLAYER_NOTES_STATE.notesRaw,
    notesText: PLAYER_NOTES_STATE.notesText,
    gmOverlayRaw: PLAYER_NOTES_STATE.gmOverlayRaw,
    gmOverlayText: PLAYER_NOTES_STATE.gmOverlayText,
  });
}

// ------------------------------------------------------------
// 💾 SAVE
// ------------------------------------------------------------
export async function savePlayerNotes(options = {}) {
  const {
    silent = false,
    skipHistory = false,
  } = options || {};

  readNotesFromInputs();

  const nextSnapshot = snapshotState();
  if (
    nextSnapshot === PLAYER_NOTES_STATE.lastSavedSnapshot &&
    PLAYER_NOTES_STATE.loaded
  ) {
    if (!silent) {
      showToast("Изменений нет");
    }
    return true;
  }

  PLAYER_NOTES_STATE.isSaving = true;
  renderNotes();

  const prevNotes = PLAYER_NOTES_STATE.notesText;
  const prevGm = PLAYER_NOTES_STATE.gmOverlayText;

  try {
    await apiWrite(
      "/player/notes",
      {
        notes: PLAYER_NOTES_STATE.notesRaw,
        player_notes: PLAYER_NOTES_STATE.notesRaw,
        gm_notes: PLAYER_NOTES_STATE.gmOverlayRaw,
        gm_overlay: PLAYER_NOTES_STATE.gmOverlayRaw,
        gmMessage: PLAYER_NOTES_STATE.gmOverlayRaw,
      },
      ["POST", "PUT", "PATCH"]
    );

    PLAYER_NOTES_STATE.source = "api";
  } catch (_) {
    PLAYER_NOTES_STATE.source = "local";
  }

  PLAYER_NOTES_STATE.notesText = docToPlainText(PLAYER_NOTES_STATE.notesRaw);
  PLAYER_NOTES_STATE.gmOverlayText = docToPlainText(PLAYER_NOTES_STATE.gmOverlayRaw);
  PLAYER_NOTES_STATE.lastSavedAt = new Date().toISOString();
  PLAYER_NOTES_STATE.lastSavedSnapshot = snapshotState();

  persistLocalSnapshot();

  PLAYER_NOTES_STATE.isSaving = false;
  renderNotes();

  if (!skipHistory) {
    if (prevNotes !== PLAYER_NOTES_STATE.notesText) {
      emitNotesHistory({
        type: "player_notes_save",
        action: "player_notes_save",
        title: "Обновлены заметки игрока",
        message: PLAYER_NOTES_STATE.notesText
          ? `Символов: ${PLAYER_NOTES_STATE.notesText.length}`
          : "Заметки игрока очищены",
      });
    }

    if (prevGm !== PLAYER_NOTES_STATE.gmOverlayText) {
      emitNotesHistory({
        scope: "gm",
        type: "gm_overlay_save",
        action: "gm_overlay_save",
        title: "Обновлено сообщение от ГМа",
        message: PLAYER_NOTES_STATE.gmOverlayText
          ? `Символов: ${PLAYER_NOTES_STATE.gmOverlayText.length}`
          : "Сообщение ГМа очищено",
      });
    }
  }

  if (!silent) {
    showToast("Заметки сохранены");
  }

  return true;
}

function queueAutosave() {
  const status = document.querySelector("#cabinet-playernotes .notes-ref-status-pill");
  if (status) status.textContent = "Есть изменения";
  if (PLAYER_NOTES_STATE.autosaveTimer) {
    clearTimeout(PLAYER_NOTES_STATE.autosaveTimer);
  }

  PLAYER_NOTES_STATE.autosaveTimer = setTimeout(() => {
    savePlayerNotes({ silent: true });
  }, 900);
}

// ------------------------------------------------------------
// 🧱 RENDER HELPERS
// ------------------------------------------------------------
function getSaveStateLabel() {
  if (PLAYER_NOTES_STATE.isSaving) return "Сохранение...";
  if (PLAYER_NOTES_STATE.lastSavedAt) {
    const time = formatTime(PLAYER_NOTES_STATE.lastSavedAt);
    return PLAYER_NOTES_STATE.source === "local" ? `Сохранено в браузере · ${time}` : `Сохранено ${time}`;
  }
  if (PLAYER_NOTES_STATE.source === "local") return "Локальная копия";
  if (PLAYER_NOTES_STATE.source === "api") return "Синхронизировано";
  return "Черновик";
}

function bindWritingTools(field, panel) {
  const toolbar = panel.nextElementSibling;
  const count = toolbar.querySelector("output");
  const refresh = () => {
    const words = field.value.match(/[^\s•☐☑]+/gu)?.length || 0;
    count.textContent = `Слов: ${words} · Знаков: ${field.value.length}`;
  };
  refresh();
  field.addEventListener("input", refresh);
  toolbar.addEventListener("click", event => {
    const action = event.target.closest("[data-note-command]")?.dataset.noteCommand;
    if (!action || field.disabled || field.readOnly) return;
    const value = field.value;
    const start = field.selectionStart, end = field.selectionEnd;
    const from = value.slice(0,start).lastIndexOf("\n")+1;
    const stop = end > start && value[end-1] === "\n" ? end-1 : end;
    const newline = value.indexOf("\n",stop);
    const to = newline < 0 ? value.length : newline;
    const lines = value.slice(from,to).split("\n");
    const marker = action === "list" ? "•" : "☐";
    const remove = lines.every(line => line.trimStart().startsWith(marker+" "));
    const change = line => line.replace(/^(\s*)(?:([•☐☑]) )?/, (_,space,old) => {
      if (action === "done") return space + (old === "☑" ? "☐ " : "☑ ");
      return space + (remove ? "" : marker+" ");
    });
    const text = lines.map(change).join("\n");
    const scroll = field.scrollTop;
    field.setRangeText(text,from,to,"select");
    if (start === end) {
      const cursor = Math.max(from,start + text.length - (to-from));
      field.setSelectionRange(cursor,cursor);
    }
    field.focus({preventScroll:true});
    field.scrollTop = scroll;
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
}

export function renderNoteSearch() {
  return `<div class="note-search cab-fields cab-actions" role="search" aria-label="Поиск в открытой заметке">
    <input type="search" placeholder="Найти в заметке" aria-label="Найти в заметке" autocomplete="off">
    <output aria-live="polite"></output>
    <button class="btn" type="button" aria-label="Предыдущее совпадение" title="Предыдущее совпадение" disabled>↑</button>
    <button class="btn" type="button" aria-label="Следующее совпадение" title="Следующее совпадение" disabled>↓</button>
  </div><div class="note-writing" role="group" aria-label="Оформление строк">
    <button type="button" data-note-command="list">• Список</button>
    <button type="button" data-note-command="task">☐ Задача</button>
    <button type="button" data-note-command="done">☑ Готово</button>
    <output></output>
  </div>`;
}

export function bindNoteSearch(field, query = "") {
  const panel = field.closest("section").querySelector(".note-search");
  bindWritingTools(field, panel);
  const input = panel.querySelector("input");
  const result = panel.querySelector("output");
  const [prev, next] = panel.querySelectorAll("button");
  let matches = [];
  let index = -1;
  function refresh() {
    const term = input.value;
    matches = [];
    index = -1;
    if (term) {
      const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      matches = Array.from(field.value.matchAll(pattern), match => match.index);
    }
    prev.disabled = next.disabled = !matches.length;
    result.textContent = term ? (matches.length ? String(matches.length) : "Нет") : "";
  }
  function jump(direction) {
    if (!matches.length) return;
    index = index < 0 ? (direction > 0 ? 0 : matches.length - 1)
      : (index + direction + matches.length) % matches.length;
    result.textContent = `${index + 1} / ${matches.length}`;
    const start = matches[index];
    field.setSelectionRange(start, start + input.value.length);
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: "nearest" });
  }
  prev.onclick = () => jump(-1);
  next.onclick = () => jump(1);
  input.oninput = refresh;
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      jump(event.shiftKey ? -1 : 1);
    }
  };
  field.addEventListener("input", refresh);
  input.value = query;
  refresh();
}

function renderEditorToolbar() {
  return `
    <div class="notes-ref-toolbar notes-ref-toolbar-round106">
      <div class="notes-ref-save-actions cab-actions">
        <button id="savePlayerNotesBtn" class="btn btn-primary" ${PLAYER_NOTES_STATE.isSaving ? "disabled" : ""}>
          ${PLAYER_NOTES_STATE.isSaving ? "Сохраняю..." : "Сохранить"}
        </button>
        <button id="reloadPlayerNotesBtn" class="btn">Обновить</button>
        <button id="clearPlayerNotesBtn" class="btn btn-danger">Очистить</button>
      </div>
      <details class="note-templates"><summary>Шаблоны</summary><div class="notes-ref-template-actions" aria-label="Быстрые шаблоны заметок">
        ${NOTES_QUICK_TEMPLATES.map((template) => `
          <button
            class="notes-ref-template-chip"
            type="button"
            data-notes-insert-template="${escapeHtml(template.key)}"
            title="Вставить шаблон: ${escapeHtml(template.label)}"
          >
            ${escapeHtml(template.label)}
          </button>
        `).join("")}
      </div></details>
    </div>
  `;
}

function renderPlayerEditorPanel() {
  return `
    <section class="cabinet-block cab-panel notes-ref-panel notes-ref-editor-panel notes-ref-editor-panel-round106">
      <div class="notes-ref-panel-head">
        <div>
          <h2 class="cab-title" id="playerNotesHeading">Заметки игрока</h2>
          <p class="muted">Сохраняются автоматически</p>
        </div>
        <span class="notes-ref-status-pill" role="status">${escapeHtml(getSaveStateLabel())}</span>
      </div>

      ${renderNoteSearch()}
      <div class="notes-ref-editor-shell">
        <textarea
          id="playerNotesTextarea" aria-labelledby="playerNotesHeading"
          rows="14"
          placeholder="Планы, подозрения, контакты, улики, маршруты, договорённости, обещания NPC..."
        >${escapeHtml(PLAYER_NOTES_STATE.notesText || PLAYER_NOTES_STATE.notesRaw || "")}</textarea>
      </div>

      ${renderEditorToolbar()}
    </section>
  `;
}

function renderGmOverlayPanel() {
  const hasContent = Boolean(trimText(PLAYER_NOTES_STATE.gmOverlayText || PLAYER_NOTES_STATE.gmOverlayRaw));
  const editable = PLAYER_NOTES_STATE.role === "gm";

  return `
    <section class="cabinet-block cab-panel notes-ref-panel notes-ref-gm-panel ${hasContent ? "has-gm-message" : "is-empty"}">
      <div class="notes-ref-panel-head">
        <div>
          <h4 id="gmOverlayHeading">Сообщение мастера</h4>
          ${editable ? '<p class="muted">Видно игроку</p>' : ''}
        </div>
      </div>

      ${
        editable
          ? `
            <textarea
              id="gmOverlayTextarea" aria-labelledby="gmOverlayHeading"
              rows="10"
              placeholder="Подсказка или сообщение для игрока…"
            >${escapeHtml(PLAYER_NOTES_STATE.gmOverlayText || PLAYER_NOTES_STATE.gmOverlayRaw || "")}</textarea>
            <div class="notes-ref-overlay-actions cab-actions">
              <button id="clearGmOverlayBtn" class="btn btn-danger" type="button">Очистить сообщение</button>
            </div>
          `
          : hasContent
            ? `
              <div class="notes-ref-gm-message">
                ${renderRichText(PLAYER_NOTES_STATE.gmOverlayRaw, "—")}
              </div>
            `
            : `
              <div class="notes-ref-empty-mini">
                <span>Сообщений пока нет.</span>
              </div>
            `
      }
    </section>
  `;
}

function renderPreviewPanel(title, content, fallback, className = "") {
  return `
    <section class="cabinet-block notes-ref-panel notes-ref-preview-panel ${escapeHtml(className)}">
      <div class="notes-ref-panel-head">
        <div>
          <div class="notes-ref-kicker">Предпросмотр</div>
          <h4>${escapeHtml(title)}</h4>
        </div>
      </div>
      <div class="notes-ref-rich-preview">
        ${renderRichText(content, fallback)}
      </div>
    </section>
  `;
}

function renderPlayerPreviewBlock() {
  const hasRich =
    typeof PLAYER_NOTES_STATE.notesRaw === "object" ||
    parseTipTapDoc(PLAYER_NOTES_STATE.notesRaw);

  if (!hasRich) return "";

  return renderPreviewPanel(
    "Форматированные заметки игрока",
    PLAYER_NOTES_STATE.notesRaw,
    "—",
    "notes-ref-player-preview"
  );
}

function renderGmPreviewBlock() {
  const hasRich =
    typeof PLAYER_NOTES_STATE.gmOverlayRaw === "object" ||
    parseTipTapDoc(PLAYER_NOTES_STATE.gmOverlayRaw);

  if (!hasRich) return "";

  return renderPreviewPanel(
    "Форматированное сообщение ГМа",
    PLAYER_NOTES_STATE.gmOverlayRaw,
    "—",
    "notes-ref-gm-preview"
  );
}

// ------------------------------------------------------------
// 🧱 MAIN RENDER
// ------------------------------------------------------------
export function renderNotes() {
  const container = getEl("cabinet-playernotes");
  if (!container) return;

  const previousSearch = container.querySelector(".note-search input");
  const searchOwner = getLocalStorageKey() + PLAYER_NOTES_STATE.role;
  const keepSearch = previousSearch?.noteOwner === searchOwner;
  const active = document.activeElement;
  const editor = active?.matches("#playerNotesTextarea, #gmOverlayTextarea") && container.contains(active)
    ? { id: active.id, start: active.selectionStart, end: active.selectionEnd, scrollTop: active.scrollTop }
    : null;

  container.innerHTML = `
    <div class="notes-ref-shell notes-ref-shell-round106" data-notes-role="${escapeHtml(PLAYER_NOTES_STATE.role)}">
      <div class="notes-ref-layout notes-ref-layout-round106">
        <main class="notes-ref-main-column">
          ${renderPlayerEditorPanel()}
          ${renderPlayerPreviewBlock()}
        </main>

        <aside class="notes-ref-side-column">
          ${PLAYER_NOTES_STATE.role === "gm" || trimText(PLAYER_NOTES_STATE.gmOverlayText || PLAYER_NOTES_STATE.gmOverlayRaw) ? renderGmOverlayPanel() : ""}
          ${PLAYER_NOTES_STATE.role === "gm" ? renderGmPreviewBlock() : ""}
        </aside>
      </div>
    </div>
  `;

  bindNotesActions();
  bindNoteSearch(getEl("playerNotesTextarea"), keepSearch ? previousSearch.value : "");
  const search = container.querySelector(".note-search input");
  search.noteOwner = searchOwner;
  if (keepSearch && active === previousSearch) search.focus({ preventScroll: true });
  if (editor) {
    const field = getEl(editor.id);
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(editor.start, editor.end);
    if (field) field.scrollTop = editor.scrollTop;
  }
}

// ------------------------------------------------------------
// 🎛 ACTIONS
// ------------------------------------------------------------
function bindNotesActions() {
  const notesArea = getEl("playerNotesTextarea");
  const gmArea = getEl("gmOverlayTextarea");
  const saveBtn = getEl("savePlayerNotesBtn");
  const reloadBtn = getEl("reloadPlayerNotesBtn");
  const clearBtn = getEl("clearPlayerNotesBtn");
  const clearGmBtn = getEl("clearGmOverlayBtn");

  if (notesArea && notesArea.dataset.boundPlayerNotes !== "1") {
    notesArea.dataset.boundPlayerNotes = "1";
    notesArea.addEventListener("input", () => {
      PLAYER_NOTES_STATE.notesRaw = notesArea.value;
      PLAYER_NOTES_STATE.notesText = notesArea.value;
      queueAutosave();
    });
  }

  if (gmArea && gmArea.dataset.boundGmOverlay !== "1") {
    gmArea.dataset.boundGmOverlay = "1";
    gmArea.addEventListener("input", () => {
      if (PLAYER_NOTES_STATE.role !== "gm") return;
      PLAYER_NOTES_STATE.gmOverlayRaw = gmArea.value;
      PLAYER_NOTES_STATE.gmOverlayText = gmArea.value;
      queueAutosave();
    });
  }

  if (saveBtn && saveBtn.dataset.boundSaveNotes !== "1") {
    saveBtn.dataset.boundSaveNotes = "1";
    saveBtn.addEventListener("click", async () => {
      await savePlayerNotes();
    });
  }

  if (reloadBtn && reloadBtn.dataset.boundReloadNotes !== "1") {
    reloadBtn.dataset.boundReloadNotes = "1";
    reloadBtn.addEventListener("click", async () => {
      await loadPlayerNotes();
      showToast("Заметки обновлены");
    });
  }

  if (clearBtn && clearBtn.dataset.boundClearNotes !== "1") {
    clearBtn.dataset.boundClearNotes = "1";
    clearBtn.addEventListener("click", async () => {
      const ok = confirm("Очистить заметки игрока?");
      if (!ok) return;

      PLAYER_NOTES_STATE.notesRaw = "";
      PLAYER_NOTES_STATE.notesText = "";
      updateInputValuesFromState();
      await savePlayerNotes({ silent: false });
      emitNotesHistory({
        type: "player_notes_clear",
        action: "player_notes_clear",
        title: "Очищены заметки игрока",
        message: "Личный блок игрока был очищен",
      });
    });
  }

  if (clearGmBtn && clearGmBtn.dataset.boundClearGmNotes !== "1") {
    clearGmBtn.dataset.boundClearGmNotes = "1";
    clearGmBtn.addEventListener("click", async () => {
      if (PLAYER_NOTES_STATE.role !== "gm") return;

      const ok = confirm("Очистить сообщение ГМа для игрока?");
      if (!ok) return;

      PLAYER_NOTES_STATE.gmOverlayRaw = "";
      PLAYER_NOTES_STATE.gmOverlayText = "";
      updateInputValuesFromState();
      await savePlayerNotes({ silent: false });
      emitNotesHistory({
        scope: "gm",
        type: "gm_overlay_clear",
        action: "gm_overlay_clear",
        title: "Очищено сообщение ГМа",
        message: "Блок сообщения для игрока был очищен",
      });
    });
  }

  document.querySelectorAll("[data-notes-insert-template]").forEach((btn) => {
    if (btn.dataset.boundNotesTemplate === "1") return;
    btn.dataset.boundNotesTemplate = "1";
    btn.addEventListener("click", (event) => {
      event.preventDefault();

      const key = btn.dataset.notesInsertTemplate;
      const template = NOTES_QUICK_TEMPLATES.find((item) => item.key === key);
      const textarea = getEl("playerNotesTextarea");

      if (!template || !textarea) return;

      insertTextIntoTextarea(textarea, template.text);
      showToast(`Добавлен шаблон: ${template.label}`);
    });
  });
}

// ------------------------------------------------------------
// 🚀 INIT
// ------------------------------------------------------------
export async function initPlayerNotes() {
  await loadPlayerNotes();
  renderNotes();
}

// ------------------------------------------------------------
// 🌉 LEGACY BRIDGE
// ------------------------------------------------------------
window.playerNotesModule = {
  loadPlayerNotes,
  renderNotes,
  savePlayerNotes,
  initPlayerNotes,
};
