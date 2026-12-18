// ============================================================
// frontend/js/cabinet.js
// Личный кабинет игрока / ГМа
// - role-based вкладки
// - открытие / закрытие модалки
// - загрузка модулей кабинета
// - LSS отдельно
// - History отдельно через history.js
// - player notes отдельно через playerNotes.js
// - GM-only private notes прямо здесь, в cabinet.js
// - инвентарь кабинета + рабочая форма кастомного предмета
// - файлы игрока: local-first + попытка API + drag&drop сортировка
// - Master Room runtime is mounted from master-room.js; legacy/internal helpers remain only as fallback/reference
// - Round 31: Master Room uses normal cabinet layout so user can exit/switch modules
// ============================================================

import {
  getLssProfile,
  getLssRaw,
  loadLSS,
  renderLSS,
} from "./longstoryshort.js";

import {
  apiDelete,
  apiGet as apiClientGet,
  apiPatch as apiClientPatch,
  apiPost as apiClientPost,
  fetchAccount,
  fetchTraders,
  fetchProfile,
  updateProfile,
} from "./api.js";

import {
  loadAccountModule,
  renderAccountModule,
} from "./account.js";

import {
  loadHistory,
  renderHistory,
} from "./history.js";

import {
  loadMapData,
  renderMaps,
} from "./maps.js";

import {
  loadQuests,
  renderQuests,
} from "./quests.js";

import {
  loadPlayerNotes,
  bindNoteSearch,
  renderNoteSearch,
  renderNotes,
} from "./playerNotes.js";

import {
  loadCodex as loadBestiari,
  renderCodex as renderBestiari,
  getCodexState as getBestiariState,
} from "./bestiari.js";

import {
  bindCombatModule,
  renderCombatModule,
} from "./combat.js";

import {
  loadMasterRoom as loadMasterRoomRuntime,
  renderMasterRoom as renderMasterRoomRuntime,
  selectMasterTable as selectMasterTableRuntime,
  initMasterRoom as initMasterRoomRuntime,
} from "./master-room.js";

import {
  apiGet,
  apiWrite as sharedApiWrite,
  escapeHtml,
  formatDateTime,
  formatTime,
  getCurrentRole,
  getCurrentUser,
  getEl,
  getHeaders,
  getToken,
  normalizeRole,
  safeArray,
  safeNumber,
  safeText as sharedSafeText,
  showToast,
  tryParseJson,
} from "./shared.js";

const CABINET_UI_STORAGE_KEY = "dnd-trader-cabinet-ui";
const CABINET_LAST_TAB_STORAGE_KEY = "dnd-trader-cabinet-last-tab";

function readStoredCabinetUiState() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    return tryParseJson(window.localStorage.getItem(CABINET_UI_STORAGE_KEY)) || {};
  } catch (_) {
    return {};
  }
}

const STORED_CABINET_UI = readStoredCabinetUiState();

function readStoredCabinetUiFlag(key, fallback = false) {
  if (Object.prototype.hasOwnProperty.call(STORED_CABINET_UI, key)) {
    return Boolean(STORED_CABINET_UI[key]);
  }
  return Boolean(fallback);
}

function readStoredCabinetActiveTab() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "";
    return String(window.localStorage.getItem(CABINET_LAST_TAB_STORAGE_KEY) || "").trim();
  } catch (_) {
    return "";
  }
}

function persistCabinetActiveTab(tabName) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const value = String(tabName || "").trim();
    if (value) window.localStorage.setItem(CABINET_LAST_TAB_STORAGE_KEY, value);
  } catch (_) {}
}

// ------------------------------------------------------------
// 🌐 STATE
// ------------------------------------------------------------
const CABINET_STATE = {
  activeTab: "myaccount",
  role: "player",
  initialized: false,
  railCollapsed: readStoredCabinetUiFlag("cabinetRailCollapsed"),
};

const GM_NOTES_STATE = {
  loaded: false,
  source: "empty",
  text: "",
  raw: "",
  isSaving: false,
  lastSavedAt: null,
};

const CABINET_INVENTORY_STATE = {
  selectedItemId: null,
  customFormOpen: false,
  filtersVisible: false,
  equipmentVisible: false,
  searchRenderTimer: null,
  customDraft: {},
};

let filesKeyboardShortcutsBound = false;

const FILES_STATE = {
  loaded: false,
  source: "empty",
  items: [],
  draggedIndex: null,
  isSaving: false,
  lastSavedAt: null,
  selectedFileId: "",
  filters: {
    search: "",
    category: "all",
    visibility: "all",
    sort: "newest",
  },
  ui: {
    uploadOpen: false, grid: true, preview: false,
    detailsOpen: true,
  },
};

const SUPPORT_STORAGE_KEY = "dnd-trader-support-tickets-v1";
const SUPPORT_ERROR_LOG_KEY = "__dndSupportErrors";

const SUPPORT_MODULE_OPTIONS = [
  ["traders", "Торговцы"],
  ["inventory", "Инвентарь"],
  ["lss", "LSS / персонаж"],
  ["history", "История"],
  ["quests", "Задания"],
  ["map", "Карта"],
  ["bestiari", "Энциклопедия / бестиарий"],
  ["files", "Файлы"],
  ["notes", "Заметки"],
  ["masterroom", "Master Room"],
  ["account", "Мой аккаунт"],
  ["support", "Поддержка"],
  ["backend", "API / backend"],
  ["data", "Данные / предметы"],
  ["other", "Другое"],
];

const SUPPORT_TYPE_OPTIONS = [
  ["bug", "Баг"],
  ["visual", "Визуальный баг"],
  ["ux", "UX-проблема"],
  ["data", "Проблема данных"],
  ["balance", "Баланс"],
  ["idea", "Идея"],
  ["api", "Ошибка API"],
];

const SUPPORT_PRIORITY_OPTIONS = [
  ["low", "Низкий"],
  ["medium", "Средний"],
  ["high", "Высокий"],
  ["critical", "Критический"],
];

const SUPPORT_STATUS_OPTIONS = [
  ["new", "Новый"],
  ["needs_info", "Нужно уточнение"],
  ["confirmed", "Подтверждён"],
  ["in_progress", "В работе"],
  ["fixed", "Исправлено"],
  ["verified", "Проверено"],
  ["closed", "Закрыто"],
];

const SUPPORT_STATE = {
  loaded: false,
  source: "empty",
  tickets: [],
  selectedTicketId: "",
  draftAttachments: [],
  lastSavedAt: null,
  filters: {
    status: "all",
    priority: "all",
    module: "all",
    search: "",
  },
};

let supportErrorCaptureBound = false;


const MASTER_ROOM_STATE = {
  loaded: false,
  source: "empty",
  tables: [],
  activeTableId: "",
  createOpen: false,
  stageMode: "table",
  railCollapsed: readStoredCabinetUiFlag("masterRoomRailCollapsedV2", true),
  heroCollapsed: readStoredCabinetUiFlag("masterRoomHeroCollapsed", true),
  sceneCollapsed: readStoredCabinetUiFlag("masterRoomSceneCollapsed"),
  journalCollapsed: readStoredCabinetUiFlag("masterRoomJournalCollapsed"),
  inviteQuery: "",
  userSearchResults: [],
  traderSearchQuery: "",
  traderSearchResults: [],
  itemSearchQuery: "",
  itemSearchResults: [],
  selectedTraderId: "",
  selectedItemId: "",
  grantQuantity: 1,
  allTraders: [],
  enemyCatalog: [],
  enemyQuery: "",
  characterPool: [],
  selectedCharacterPoolValue: "lss-current",
  combatDiceOpen: true,
  combatLogOpen: true,
  combatLogFilter: "all",
  combatHideSecondary: false,
  combatEventType: "roll",
  activeSheetMemberId: "",
  pollTimer: null,
  pollFailures: 0,
  pollPausedUntil: 0,
  pollInFlight: false,
  inviteSearchTimer: null,
  itemSearchTimer: null,
  createDraft: {},
  tableDrafts: {},
  memberCharacterDrafts: {},
  combatDiceType: "d20",
  combatLastRoll: null,
};

const CODEX_STATE = {
  query: "",
  category: "all",
  selectedId: "",
};

const CABINET_RUNTIME = {
  refreshing: false,
  pendingRefresh: false,
  floatingNavTimer: null,
  floatingNavHideTimer: null,
};

// ------------------------------------------------------------
// 🧰 HELPERS
// ------------------------------------------------------------
function persistCabinetUiState() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      CABINET_UI_STORAGE_KEY,
      JSON.stringify({
        cabinetRailCollapsed: Boolean(CABINET_STATE.railCollapsed),
        masterRoomRailCollapsed: Boolean(MASTER_ROOM_STATE.railCollapsed),
        masterRoomRailCollapsedV2: Boolean(MASTER_ROOM_STATE.railCollapsed),
        masterRoomHeroCollapsed: Boolean(MASTER_ROOM_STATE.heroCollapsed),
        masterRoomSceneCollapsed: Boolean(MASTER_ROOM_STATE.sceneCollapsed),
        masterRoomJournalCollapsed: Boolean(MASTER_ROOM_STATE.journalCollapsed),
      })
    );
  } catch (_) {}
}

function getCabinetScrollRoot() {
  const modal = getEl("cabinetModal");
  return modal?.querySelector(".cabinet-modal-content") || document.scrollingElement || document.documentElement;
}

function scrollCabinetToTop() {
  const root = getCabinetScrollRoot();
  if (root && "scrollTo" in root) {
    root.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function scrollCabinetAnchor(anchor) {
  const key = String(anchor || "").trim();
  if (!key || key === "top") {
    scrollCabinetToTop();
    return;
  }

  const target = document.querySelector(`[data-cabinet-anchor="${key}"]`);
  if (target && typeof scrollCabinetTo === "function") {
    scrollCabinetTo(target);
    return;
  }
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function safeText(value, fallback = "—") {
  return sharedSafeText(value, fallback);
}

async function apiWrite(urls, body, methods = ["POST", "PUT", "PATCH"]) {
  const result = await sharedApiWrite(urls, body, methods);
  if (result === null) {
    throw new Error("Failed to save");
  }
  return result;
}

function clampText(value, maxLength = 120) {
  const text = safeText(value, "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength).trim()}…` : text;
}

function getInventoryState() {
  if (Array.isArray(window.__appStateInventory)) {
    window.__appStateInventory = mergeStoredCustomInventoryItems(window.__appStateInventory);
    if (window.__appState && typeof window.__appState === "object") {
      window.__appState.inventory = window.__appStateInventory;
    }
    return window.__appStateInventory;
  }

  try {
    const raw = localStorage.getItem("dnd_inventory");
    const parsed = tryParseJson(raw);
    if (Array.isArray(parsed)) {
      window.__appStateInventory = mergeStoredCustomInventoryItems(parsed);
      if (window.__appState && typeof window.__appState === "object") {
        window.__appState.inventory = window.__appStateInventory;
      }
      return window.__appStateInventory;
    }
  } catch (_) {}

  window.__appStateInventory = mergeStoredCustomInventoryItems([]);
  if (window.__appState && typeof window.__appState === "object") {
    window.__appState.inventory = window.__appStateInventory;
  }
  return window.__appStateInventory;
}

function getCustomInventoryStorageKey() {
  return getUserScopedKey("cabinetCustomInventory");
}

function getInventoryEntryKey(item) {
  const localId = String(item?.local_id || "").trim();
  if (localId) return `local:${localId}`;

  const id = Number(item?.item_id ?? item?.id ?? 0);
  const source = String(item?.source || "").trim().toLowerCase();
  if (item?.is_custom || source === "cabinet_custom") return `custom:${id || item?.name || ""}`;
  return `server:${id || item?.name || ""}`;
}

function normalizeCustomInventoryItem(item, index = 0) {
  const source = item && typeof item === "object" ? item : {};
  const rawId = Number(source.item_id ?? source.id ?? 0);
  const id = Number.isFinite(rawId) && rawId > 0 ? rawId : 1000000 + index + 1;
  const quantity = Math.max(1, Math.floor(safeNumber(source.quantity, 1)));

  return {
    ...source,
    id,
    item_id: id,
    local_id: String(source.local_id || `custom_${id}`).trim(),
    source: "cabinet_custom",
    is_custom: true,
    quantity,
    stock: Math.max(quantity, Math.floor(safeNumber(source.stock, quantity))),
  };
}

function loadCustomInventoryItemsLocal() {
  const buckets = [];

  try {
    const scoped = tryParseJson(localStorage.getItem(getCustomInventoryStorageKey()));
    if (Array.isArray(scoped)) buckets.push(...scoped);
  } catch (_) {}

  try {
    const legacy = tryParseJson(localStorage.getItem("dnd_inventory"));
    if (Array.isArray(legacy)) {
      buckets.push(...legacy.filter((item) => Boolean(item?.is_custom)));
    }
  } catch (_) {}

  const seen = new Set();
  return buckets
    .map((item, index) => normalizeCustomInventoryItem(item, index))
    .filter((item) => {
      const key = getInventoryEntryKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function mergeStoredCustomInventoryItems(items) {
  const merged = Array.isArray(items) ? [...items] : [];
  const seen = new Set(merged.map(getInventoryEntryKey));

  loadCustomInventoryItemsLocal().forEach((item) => {
    const key = getInventoryEntryKey(item);
    if (seen.has(key)) return;
    merged.push(item);
    seen.add(key);
  });

  return merged;
}

function saveInventoryStateLocal(items = getInventoryState()) {
  const inventory = Array.isArray(items) ? items : [];
  const customItems = inventory
    .filter((item) => Boolean(item?.is_custom))
    .map((item, index) => normalizeCustomInventoryItem(item, index));

  try {
    localStorage.setItem("dnd_inventory", JSON.stringify(inventory));
  } catch (_) {}

  try {
    localStorage.setItem(getCustomInventoryStorageKey(), JSON.stringify(customItems));
  } catch (_) {}
}

function syncInventoryToUi(items = window.__appStateInventory) {
  const inventory = Array.isArray(items) ? items : getInventoryState();
  window.__appStateInventory = inventory;
  if (window.__appState && typeof window.__appState === "object") {
    window.__appState.inventory = inventory;
  }
  saveInventoryStateLocal(inventory);

  try {
    window.dispatchEvent(new CustomEvent("dnd:inventory:changed", { detail: { inventory } }));
  } catch (_) {}
}

async function tryPersistInventoryToServer() {
  saveInventoryStateLocal(getInventoryState());
  return { status: "local", reason: "custom_inventory_local_first" };
}

function openModal(modal) {
  if (modal) modal.style.display = "block";
}

function closeModal(modal) {
  if (modal) modal.style.display = "none";
}

function emitCabinetHistory(detail) {
  const payload = {
    created_at: new Date().toISOString(),
    ...detail,
  };

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:history:add", {
        detail: payload,
      })
    );
  } catch (_) {}

  try {
    if (window.historyModule?.appendHistoryEntry) {
      window.historyModule.appendHistoryEntry(payload, {
        rerender: false,
        persistLocal: true,
        prepend: true,
      });
    }
  } catch (_) {}
}

function syncCurrentUserProfile(userPatch = {}) {
  const currentUser = getCurrentUser() || {};
  const nextUser = {
    ...currentUser,
    ...(userPatch && typeof userPatch === "object" ? userPatch : {}),
  };

  window.__appUser = nextUser;
  window.__appUserRole = normalizeRole(nextUser.role || currentUser.role || "player");
  window.__userRole = window.__appUserRole;
  document.body.dataset.role = window.__appUserRole;

  try {
    localStorage.setItem("user", JSON.stringify(nextUser));
  } catch (_) {}

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:role:changed", {
        detail: { role: window.__appUserRole, user: nextUser },
      })
    );
  } catch (_) {}

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:user:updated", {
        detail: { user: nextUser },
      })
    );
  } catch (_) {}
}

function getUserScopedKey(base) {
  const user = getCurrentUser();
  const userKey =
    user?.email ||
    user?.id ||
    (getToken() ? "auth-user" : "guest");

  return `${base}:${userKey}`;
}

function rarityClass(value) {
  const key = normalizeRarityValue(value);
  return Object.hasOwn(inventoryRarities, key) ? "rarity-" + key.replace(" ", "") : "rarity-common";
}

function formatPriceLabel(item) {
  if (item?.sell_price_label) return item.sell_price_label;
  if (item?.price_label) return item.price_label;

  const gold = safeNumber(item?.sell_price_gold ?? item?.price_gold ?? 0, 0);
  const silver = safeNumber(item?.sell_price_silver ?? item?.price_silver ?? 0, 0);
  const copper = safeNumber(item?.sell_price_copper ?? item?.price_copper ?? 0, 0);

  const parts = [];
  if (gold) parts.push(`${gold}з`);
  if (silver) parts.push(`${silver}с`);
  if (copper) parts.push(`${copper}м`);

  return parts.length ? parts.join(" ") : "—";
}

function moneyPartsToCp(gold = 0, silver = 0, copper = 0) {
  return Math.max(
    0,
    safeNumber(gold, 0) * 10000 +
      safeNumber(silver, 0) * 100 +
      safeNumber(copper, 0)
  );
}

function cpToMoneyParts(cp = 0) {
  const total = Math.max(0, safeNumber(cp, 0));
  const gold = Math.floor(total / 10000);
  const goldRest = total % 10000;
  const silver = Math.floor(goldRest / 100);
  const copper = goldRest % 100;
  return { gold, silver, copper };
}

function getInventoryCount(items) {
  return (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + Math.max(1, safeNumber(item?.quantity, 1)),
    0
  );
}

function getNextCustomItemId(items) {
  const maxExisting = (Array.isArray(items) ? items : []).reduce((max, item) => {
    const id = Number(item?.item_id ?? item?.id ?? 0);
    return Number.isFinite(id) ? Math.max(max, id) : max;
  }, 1000000);

  return maxExisting + 1;
}

function normalizeQuality(value) {
  const raw = String(value || "").trim().toLowerCase();

  if (!raw) return "стандартное";
  if (raw === "good" || raw === "хорошее") return "хорошее";
  if (raw === "perfect" || raw === "идеальное") return "идеальное";
  return raw;
}

const inventoryRarities = {
    common: "Обычный",
    uncommon: "Необычный",
    rare: "Редкий",
    "very rare": "Очень редкий",
    legendary: "Легендарный",
    artifact: "Артефакт",
  };

function normalizeRarityValue(value) {
  const raw = String(value || "").trim().toLowerCase();

  if (!raw) return "common";
  if (raw === "veryrare") return "very rare";
  for (const [key,label] of Object.entries(inventoryRarities)) {
    if (raw === label.toLowerCase()) return key;
  }
  return raw;
}

function stripKnownFieldPrefix(value, labels = []) {
  let text = safeText(value, "").trim();
  labels.forEach((label) => {
    const escaped = String(label || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!escaped) return;
    text = text.replace(new RegExp(`^${escaped}\\s*[:—-]\\s*`, "i"), "").trim();
  });
  return text;
}

function readCustomItemNumber(id, options = {}) {
  const el = getEl(id);
  const raw = String(el?.value ?? "").trim().replace(",", ".");
  const fallback = options.fallback ?? 0;
  const min = options.min ?? 0;
  const label = options.label || "Значение";
  const integer = options.integer !== false;
  const disallowZero = Boolean(options.disallowZero);

  if (!raw) return fallback;

  const number = Number(raw);
  if (!Number.isFinite(number) || number < min || (disallowZero && number === 0)) {
    throw new Error(`${label} должно быть больше нуля`);
  }

  return integer ? Math.floor(number) : number;
}

function normalizeCustomNumberInputValue(input, options = {}) {
  if (!input) return;
  const allowDecimal = Boolean(options.allowDecimal);
  const min = Number(options.min ?? input.min ?? 0);
  const raw = String(input.value || "");
  if (!raw) return;

  let next = raw.replace(",", ".");
  next = allowDecimal
    ? next.replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1")
    : next.replace(/\D/g, "");

  if (next.length > 1 && next.startsWith("0") && next[1] !== ".") {
    next = next.replace(/^0+/, "") || "0";
  }

  if (Number.isFinite(min) && min > 0 && Number(next) < min) {
    next = "";
  }

  if (options.disallowZero && Number(next) === 0) {
    next = "";
  }

  if (input.value !== next) input.value = next;
}

function bindCustomItemNumberGuards() {
  [
    ["customItemQuantity", { min: 1, fallback: "1" }],
    ["customItemPriceGold", { min: 0, disallowZero: true }],
    ["customItemPriceSilver", { min: 0, disallowZero: true }],
    ["customItemPriceCopper", { min: 0, disallowZero: true }],
    ["customItemWeight", { min: 0, allowDecimal: true, disallowZero: true }],
  ].forEach(([id, options]) => {
    const input = getEl(id);
    if (!input || input.dataset.boundCustomNumberGuard === "1") return;
    input.dataset.boundCustomNumberGuard = "1";
    input.addEventListener("input", () => normalizeCustomNumberInputValue(input, options));
    input.addEventListener("blur", () => {
      normalizeCustomNumberInputValue(input, options);
      if (!String(input.value || "").trim() && options.fallback) {
        input.value = options.fallback;
      }
      setCustomItemDraftValue(id, input.value || "");
    });
  });
}

function bindCustomItemDraftInputs() {
  Object.keys(getCustomItemDraftDefaults()).forEach((id) => {
    const input = getEl(id);
    if (!input || input.dataset.boundCustomItemDraft === "1") return;
    input.dataset.boundCustomItemDraft = "1";
    const sync = () => {
      setCustomItemDraftValue(id, input.type === "checkbox" ? Boolean(input.checked) : input.value || "");
    };
    input.addEventListener("input", sync);
    input.addEventListener("change", sync);
  });
}

async function readFileAsDataUrl(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes) {
  const value = Math.max(0, safeNumber(bytes, 0));
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function fileTypeLabel(type) {
  const raw = String(type || "").trim().toLowerCase();
  if (!raw) return "file";
  if (raw.includes("image")) return "image";
  if (raw.includes("pdf")) return "pdf";
  if (raw.includes("json")) return "json";
  if (raw.includes("text")) return "text";
  return raw;
}

// ------------------------------------------------------------
// 📑 TAB CONFIG
// ------------------------------------------------------------
function getCabinetTabMeta(tabName) {
  const meta = {
    myaccount: {
      icon: "👤",
      text: "Мой аккаунт",
      headerTitle: "Мой аккаунт",
      subtitle: "Профиль, друзья, чат, настройки, персонажи и social-слой без отдельного приложения.",
      group: "account",
    },
    project: {
      icon: "💛",
      text: "О проекте",
      headerTitle: "О проекте",
      subtitle: "Короткая витрина D&D Trader и дорожная карта развития.",
      group: "support",
    },
    support: {
      icon: "🛠️",
      text: "Поддержка",
      headerTitle: "Поддержка",
      subtitle: "Багтрекер и саппорт: скрин, описание, шаги воспроизведения, приоритет и отчёт окружения.",
      group: "support",
    },
    inventory: {
      icon: "🎒",
      text: "Инвентарь",
      headerTitle: "Инвентарь",
      subtitle: "Предметы персонажа, экипировка, кастомные находки и локальные заметки по снаряжению.",
      group: "player",
    },
    lss: {
      icon: "📖",
      text: "Персонаж",
      headerTitle: "Long Story Short",
      subtitle: "Лист персонажа, импорт, просмотр, быстрые правки и игровые броски.",
      group: "player",
    },
    history: {
      icon: "📜",
      text: "История",
      headerTitle: "История",
      subtitle: "Хроника действий, торговли, заметок, карты, партии и событий кампании.",
      group: "journal",
    },
    quests: {
      icon: "🧭",
      text: "Задания",
      headerTitle: "Задания",
      subtitle: "Задания, чекпоинты, ачивки и летопись кампании внутри кабинета.",
      group: "journal",
    },
    map: {
      icon: "🗺️",
      text: "Карта",
      headerTitle: "Карта мира",
      subtitle: "Практический инструмент карты: изображение, маркеры, масштаб, панорама и заметки по локациям.",
      group: "world",
    },
    bestiari: {
      icon: "📚",
      text: "Энциклопедия",
      headerTitle: "Энциклопедия",
      subtitle: "Справочник мира: сущности, монстры, лор, предметы и связанные записи.",
      group: "world",
    },
    files: {
      icon: "📁",
      text: "Файлы",
      headerTitle: "Файлы",
      subtitle: "Архив партии и личные материалы кампании без превращения в облачную админку.",
      group: "player",
    },
    playernotes: {
      icon: "📝",
      text: "Заметки",
      headerTitle: "Заметки игрока",
      subtitle: "Личные заметки, сообщение от ГМа и быстрый autosave для кампании.",
      group: "journal",
    },
    masterroom: {
      icon: "🛡️",
      text: "Master Room",
      headerTitle: "Master Room",
      subtitle: "Главный GM-контур: столы, партия, доступы, торговцы, выдача, бой и журнал.",
      group: "gm",
      priority: "primary",
    },
    gmnotes: {
      icon: "🛡️",
      text: "Заметки ГМа",
      headerTitle: "Заметки ГМа",
      subtitle: "Приватные заметки мастера и служебные записи по столу.",
      group: "gm",
      priority: "gm-only",
    },
  };

  return meta[tabName] || {
    icon: "•",
    text: "Раздел",
    headerTitle: "Раздел",
    subtitle: "Модуль кабинета D&D Trader.",
    group: "misc",
  };
}

function getVisibleTabsByRole(role) {
  const baseKeys = [
    "myaccount",
    "inventory",
    "lss",
    "history",
    "quests",
    "map",
    "bestiari",
    "files",
    "playernotes",
    "masterroom",
    "support",
    "project",
  ];

  if (role === "gm") {
    baseKeys.push("gmnotes");
  }

  return baseKeys.map((key) => {
    const meta = getCabinetTabMeta(key);
    return {
      key,
      label: `${meta.icon} ${meta.text}`,
      ...meta,
    };
  });
}

function getSectionIdForTab(tabName) {
  const map = {
    myaccount: "cabinet-myaccount",
    project: "cabinet-project",
    support: "cabinet-support",
    inventory: "cabinet-inventory",
    lss: "cabinet-lss",
    history: "cabinet-history",
    quests: "cabinet-quests",
    map: "cabinet-map",
    bestiari: "cabinet-bestiari",
    files: "cabinet-files",
    playernotes: "cabinet-playernotes",
    masterroom: "cabinet-masterroom",
    gmnotes: "cabinet-gmnotes",
  };

  return map[tabName] || "cabinet-inventory";
}

function hideAllCabinetSections() {
  [
    "cabinet-myaccount",
    "cabinet-project",
    "cabinet-support",
    "cabinet-inventory",
    "cabinet-lss",
    "cabinet-history",
    "cabinet-quests",
    "cabinet-map",
    "cabinet-bestiari",
    "cabinet-files",
    "cabinet-playernotes",
    "cabinet-masterroom",
    "cabinet-gmnotes",
  ].forEach((id) => {
    const el = getEl(id);
    if (el) el.classList.add("tab-hidden");
  });
}

function setActiveCabinetButton(tabName) {
  document.querySelectorAll("[data-cabinet-tab]").forEach((btn) => {
    const active = btn.dataset.cabinetTab === tabName;
    btn.classList.toggle("active", active);
    if (btn.classList.contains("cabinet-rail-btn")) btn.setAttribute("aria-current", active ? "page" : "false");
  });
  const menu = getEl("cabinetMobileTabs");
  if (menu) {
    menu.setAttribute("aria-expanded", "false");
    getEl("cabinetTabButtons").classList.remove("cabinet-mobile-tabs-open");
    const selected = getEl("cabinetTabList")?.querySelector('[aria-current="page"] .cabinet-rail-btn-text');
    menu.querySelector("[data-cabinet-mobile-label]").textContent = selected?.textContent || "Разделы кабинета";
  }
}

function splitCabinetTabLabel(label) {
  const text = String(label || "").trim();
  const match = text.match(/^([^\s]+)\s+(.*)$/);
  if (!match) {
    return {
      icon: "•",
      text,
    };
  }

  return {
    icon: match[1] || "•",
    text: match[2] || text,
  };
}

function getCabinetActiveTabLabel() {
  return (
    getVisibleTabsByRole(CABINET_STATE.role).find((tab) => tab.key === CABINET_STATE.activeTab)?.label ||
    "Раздел"
  );
}

function applyCabinetModalLayout() {
  const modal = getEl("cabinetModal");
  if (!modal) return;

  const content =
    modal.querySelector(".cabinet-modal-content") ||
    modal.querySelector(".modal-content");

  const layout = modal.querySelector(".cabinet-layout");
  const sidebar = modal.querySelector(".cabinet-sidebar");
  const main = modal.querySelector(".cabinet-main");
  const closeBtn = content?.querySelector(".close");
  // Round 31: Master Room must not become a fullscreen trap.
  // Keep the regular cabinet sidebar/header visible so the user can switch modules.
  const isWorkspaceMode = false;
  const railCollapsed = Boolean(CABINET_STATE.railCollapsed);

  modal.dataset.cabinetLayoutMode = isWorkspaceMode ? "workspace" : "modal";
  modal.classList.toggle("cabinet-rail-collapsed", railCollapsed);

  if (content) {
    if (isWorkspaceMode) {
      content.style.position = "relative";
      content.style.width = "100%";
      content.style.maxWidth = "none";
      content.style.maxHeight = "calc(100vh - 16px)";
      content.style.minHeight = "calc(100vh - 16px)";
      content.style.margin = "0 auto";
      content.style.padding = "20px 20px 22px";
      content.style.overflow = "hidden auto";
    } else {
      const desktopWidth = window.innerWidth <= 900
        ? "calc(100vw - 20px)"
        : "calc(100vw - 24px)";

      content.style.position = "relative";
      content.style.width = `min(1680px, ${desktopWidth})`;
      content.style.maxWidth = "1680px";
      content.style.height = "calc(100vh - 24px)";
      content.style.maxHeight = "calc(100vh - 24px)";
      content.style.minHeight = "calc(100vh - 24px)";
      content.style.margin = "12px auto";
      content.style.padding = "14px";
      content.style.overflow = "hidden auto";
    }
  }

  if (layout) {
    layout.style.display = "grid";
    layout.style.gridTemplateColumns = isWorkspaceMode
      ? (window.innerWidth <= 1180 ? "1fr" : `${railCollapsed ? "76px" : "240px"} minmax(0, 1fr)`)
      : (window.innerWidth <= 1180 ? "1fr" : `${railCollapsed ? "68px" : "210px"} minmax(0, 1fr)`);
    layout.style.gap = isWorkspaceMode ? "16px" : "14px";
    layout.style.alignItems = "start";
  }

  if (sidebar) {
    sidebar.style.minWidth = "0";
  }

  if (main) {
    main.style.minWidth = "0";
  }

  if (closeBtn) {
    closeBtn.style.position = "absolute";
    closeBtn.style.top = "10px";
    closeBtn.style.right = "10px";
    closeBtn.style.left = "auto";
    closeBtn.style.zIndex = "8";
    closeBtn.style.width = "30px";
    closeBtn.style.height = "30px";
    closeBtn.style.minHeight = "30px";
    closeBtn.style.fontSize = "19px";
  }
}

function updateCabinetViewState(isOpen = false) {
  const body = document.body;
  if (!body) return;

  body.classList.toggle("cabinet-open", Boolean(isOpen));
  body.dataset.cabinetActiveTab = isOpen && CABINET_STATE.activeTab ? CABINET_STATE.activeTab : "";

  [
    "cabinet-tab-inventory",
    "cabinet-tab-myaccount",
    "cabinet-tab-project",
    "cabinet-tab-support",
    "cabinet-tab-lss",
    "cabinet-tab-history",
    "cabinet-tab-quests",
    "cabinet-tab-map",
    "cabinet-tab-bestiari",
    "cabinet-tab-files",
    "cabinet-tab-playernotes",
    "cabinet-tab-gmnotes",
    "cabinet-tab-masterroom",
    "cabinet-masterroom-battle-focus",
  ].forEach((className) => body.classList.remove(className));

  if (isOpen && CABINET_STATE.activeTab) {
    body.classList.add(`cabinet-tab-${CABINET_STATE.activeTab}`);
  }
}

function getEquippedEntries() {
  const equipment = getEquipmentState();
  const result = [];

  EQUIPMENT_SLOT_CONFIG.forEach((slot) => {
    const itemId = Number(equipment?.[slot.key]?.itemId);
    const item = itemId ? findInventoryItemById(itemId) : null;

    if (item) {
      result.push({
        slotKey: slot.key,
        slotLabel: slot.label,
        item,
      });
    }
  });

  return result;
}

function renderEquippedItemsInlineSummary() {
  const equipped = getEquippedEntries();

  if (!equipped.length) {
    return `<div class="muted" style="font-size:0.82rem;">Ничего не надето. Открой слоты только когда они реально нужны.</div>`;
  }

  return `
    <div class="trader-meta" style="gap:6px; flex-wrap:wrap;">
      ${equipped
        .map((entry) => `
          <span class="meta-item" title="${escapeHtml(entry.slotLabel)}">
            ${escapeHtml(entry.slotLabel)}: ${escapeHtml(entry.item?.name || "Предмет")}
          </span>
        `)
        .join("")}
    </div>
  `;
}

function inventoryCategoryLabel(value) {
  const raw = String(value || "").trim().toLowerCase();

  const map = {
    accessory: "Аксессуары",
    amulet: "Амулеты",
    ring: "Кольца",
    potion: "Зелья",
    alchemy: "Алхимия",
    armor: "Броня",
    consumables: "Расходники",
    food_drink: "Еда и напитки",
    misc: "Разное",
    potions_elixirs: "Зелья и эликсиры",
    tools: "Инструменты",
    weapon: "Оружие",
    "прочее": "Разное",
  };

  return map[raw] || safeText(value, "—");
}

function rarityLabel(value) {
  const raw = normalizeRarityValue(value);

  const map = inventoryRarities;

  return map[raw] || safeText(value, "—");
}

// ------------------------------------------------------------
// 🏗️ SHELL
// ------------------------------------------------------------
function ensureCabinetStructure() {
  const modal = getEl("cabinetModal");
  if (!modal) return null;

  modal.classList.add("dt-cabinet-shell");
  modal.dataset.cabinetRuntime = "round9";

  const tabButtons = getEl("cabinetTabButtons");
  const header = getEl("cabinetHeader");
  const main = modal.querySelector(".cabinet-main");

  if (!tabButtons || !header || !main) {
    console.warn("Cabinet DOM structure incomplete");
  }

  if (main && !getEl("cabinet-bestiari")) {
    const section = document.createElement("div");
    section.id = "cabinet-bestiari";
    section.className = "cabinet-section tab-hidden";
    main.appendChild(section);
  }

  if (main && !getEl("cabinet-masterroom")) {
    const section = document.createElement("div");
    section.id = "cabinet-masterroom";
    section.className = "cabinet-section tab-hidden";
    main.appendChild(section);
  }

  if (main && !getEl("cabinet-myaccount")) {
    const section = document.createElement("div");
    section.id = "cabinet-myaccount";
    section.className = "cabinet-section tab-hidden";
    main.insertBefore(section, header?.parentElement === main ? header.nextSibling : main.firstChild);
  }

  const accountSection = getEl("cabinet-myaccount");
  if (main && header?.parentElement === main && accountSection && accountSection.previousElementSibling !== header) {
    main.insertBefore(accountSection, header.nextSibling);
  }

  if (main && !getEl("cabinet-project")) {
    const section = document.createElement("div");
    section.id = "cabinet-project";
    section.className = "cabinet-section tab-hidden";
    const inventorySection = getEl("cabinet-inventory");
    if (inventorySection) {
      main.insertBefore(section, inventorySection);
    } else {
      main.appendChild(section);
    }
  }

  if (main && !getEl("cabinet-support")) {
    const section = document.createElement("div");
    section.id = "cabinet-support";
    section.className = "cabinet-section tab-hidden";
    const projectSection = getEl("cabinet-project");
    if (projectSection) {
      main.insertBefore(section, projectSection);
    } else {
      main.appendChild(section);
    }
  }

  applyCabinetModalLayout();
  return modal;
}

function renderCabinetHeader() {
  const header = getEl("cabinetHeader");
  if (!header) return;

  // ROUND 41: the old generic cabinet section header duplicated every real module hero
  // (for example: "Личный кабинет / Задания" above the actual quest journal).
  // Reference-driven screens now own their title/context inside the module itself.
  // The modal close button remains in the static modal chrome, so hiding this header
  // does not trap the user inside the cabinet.
  header.innerHTML = "";
  header.hidden = true;
  header.classList.add("cabinet-header-disabled");

  bindCabinetHeaderActions();
}

// One set of menu icons for the expanded, compact and mobile layouts.
const cabinetIconPaths = {
  myaccount: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 6 0 0 1 16 0v2Z",
  traders: "M3 9h18l-3-6H6ZM3 9a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0M5 12v9h14v-9M10 21v-6h4v6",
  inventory: "M4 20V10a7 7 0 0 1 7-7h2a7 7 0 0 1 7 7v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1ZM8 18v-6h8v6ZM10 8h4",
  lss: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6ZM12 6v11M8 10h8",
  history: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l4 2",
  quests: "M5 3h14v18H5ZM8 9l2 2 5-5M9 15h6M9 18h4",
  map: "M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2ZM9 3v16M15 5v16",
  bestiari: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1Zm0 0v14",
  files: "M2 6V4h7l3 3h10v13H2ZM2 10h20",
  playernotes: "M4 20l5-1L21 7l-4-4L5 15ZM14 6l4 4M5 15l4 4",
  masterroom: "M3 6l5 5 4-8 4 8 5-5-2 11H5ZM6 21h12",
  gmnotes: "M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
  support: "M3 13v-2a9 9 0 0 1 18 0v6h-4v-6h4M3 11h4v6H3ZM20 17q0 4-8 4",
  project: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v6M12 7v.5",
};

function cabinetIcon(key) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${cabinetIconPaths[key] || cabinetIconPaths.project}"/></svg>`;
}

function renderCabinetTabs() {
  const root = getEl("cabinetTabButtons");
  if (!root) return;

  const tabs = getVisibleTabsByRole(CABINET_STATE.role);
  tabs.splice(1, 0, { key: "traders", text: "Торговцы", label: "Торговцы" });

  const tabButtonsHtml = tabs
    .map((tab) => {
      const active = tab.key === CABINET_STATE.activeTab;
      const parts = splitCabinetTabLabel(tab.label);

      return `
        <button
          class="btn cabinet-rail-btn cabinet-rail-btn-${escapeHtml(tab.key)} ${tab.priority ? `cabinet-rail-btn-${escapeHtml(tab.priority)}` : ""} ${active ? "active" : ""}"
          ${tab.key === "traders" ? "data-return-market" : `data-cabinet-tab="${escapeHtml(tab.key)}"`}
          aria-label="${escapeHtml(tab.text || parts.text)}"
          data-cabinet-tab-group="${escapeHtml(tab.group || "main")}"
          title="${escapeHtml(tab.text || parts.text)}"
          aria-current="${active ? "page" : "false"}"
        >
          <span class="cabinet-rail-btn-inner">
            <span class="cabinet-rail-btn-icon">${cabinetIcon(tab.key)}</span>
            <span class="cabinet-rail-btn-text">${escapeHtml(tab.text || parts.text)}</span>
          </span>
        </button>
      `;
    })
    .join("");

  root.innerHTML = `
    <button
      class="btn cabinet-rail-toggle-btn"
      type="button"
      id="cabinetRailToggleBtn" aria-controls="cabinetTabList" aria-expanded="${!CABINET_STATE.railCollapsed}"
      title="${CABINET_STATE.railCollapsed ? "Развернуть меню" : "Свернуть меню"}"
      aria-label="${CABINET_STATE.railCollapsed ? "Развернуть меню" : "Свернуть меню"}"
    >
      <span>${CABINET_STATE.railCollapsed ? "›" : "‹"}</span>
    </button>
    <button class="btn cabinet-mobile-tabs" type="button" id="cabinetMobileTabs"
      aria-expanded="false" aria-controls="cabinetTabList">
      <span data-cabinet-mobile-label>${escapeHtml(tabs.find((tab) => tab.key === CABINET_STATE.activeTab)?.text || "Разделы кабинета")}</span>
      <span aria-hidden="true">⌄</span>
    </button>
    <div class="cabinet-tab-buttons-list" id="cabinetTabList">
      ${tabButtonsHtml}
    </div>
  `;

  root.querySelector("[data-return-market]").addEventListener("click", closeCabinet);
  const mobileTabs = getEl("cabinetMobileTabs");
  mobileTabs.addEventListener("click", () => {
    const open = root.classList.toggle("cabinet-mobile-tabs-open");
    mobileTabs.setAttribute("aria-expanded", String(open));
  });
  root.querySelector("#cabinetTabList").addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !root.classList.contains("cabinet-mobile-tabs-open")) return;
    event.preventDefault();
    mobileTabs.click();
    mobileTabs.focus();
  });
  bindCabinetHeaderActions();
}

function bindCabinetHeaderActions() {
  const railToggleBtn = getEl("cabinetRailToggleBtn");
  if (railToggleBtn && railToggleBtn.dataset.boundCabinetRailToggle !== "1") {
    railToggleBtn.dataset.boundCabinetRailToggle = "1";
    railToggleBtn.addEventListener("click", () => {
      CABINET_STATE.railCollapsed = !CABINET_STATE.railCollapsed;
      persistCabinetUiState();
      applyCabinetModalLayout();
      renderCabinetTabs();
      bindCabinetTabs();
      getEl("cabinetRailToggleBtn")?.focus();
    });
  }

  document.querySelectorAll("[data-cabinet-logout]").forEach((logoutBtn) => {
    if (logoutBtn.dataset.boundCabinetLogout === "1") return;
    logoutBtn.dataset.boundCabinetLogout = "1";
    logoutBtn.addEventListener("click", () => {
      closeCabinet();
      document.getElementById("logoutBtn")?.click();
    });
  });
}


// ------------------------------------------------------------
// 🛠 SUPPORT / BUGTRACKER
// ------------------------------------------------------------
function getSupportOptionLabel(options, value, fallback = "—") {
  const entry = options.find(([key]) => key === value);
  return entry?.[1] || fallback;
}

function getSupportPriorityLabel(value) {
  return getSupportOptionLabel(SUPPORT_PRIORITY_OPTIONS, value, "Средний");
}

function getSupportStatusLabel(value) {
  return getSupportOptionLabel(SUPPORT_STATUS_OPTIONS, value, "Новый");
}

function getSupportTypeLabel(value) {
  return getSupportOptionLabel(SUPPORT_TYPE_OPTIONS, value, "Баг");
}

function getSupportModuleLabel(value) {
  return getSupportOptionLabel(SUPPORT_MODULE_OPTIONS, value, "Другое");
}

function getSupportTicketsFromStorage() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(SUPPORT_STORAGE_KEY);
    const parsed = tryParseJson(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function persistSupportTickets() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    window.localStorage.setItem(SUPPORT_STORAGE_KEY, JSON.stringify(SUPPORT_STATE.tickets));
    SUPPORT_STATE.lastSavedAt = new Date().toISOString();
    return true;
  } catch (error) {
    console.warn("Support tickets save failed", error);
    showToast("Не удалось сохранить отчёт в браузере");
    return false;
  }
}

function createSupportId() {
  return `sup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeSupportTicket(raw = {}) {
  const now = new Date().toISOString();
  const id = String(raw.id || createSupportId()).trim();

  return {
    id,
    title: sharedSafeText(raw.title || raw.summary || "Без названия").slice(0, 140),
    module: SUPPORT_MODULE_OPTIONS.some(([key]) => key === raw.module) ? raw.module : "other",
    type: SUPPORT_TYPE_OPTIONS.some(([key]) => key === raw.type) ? raw.type : "bug",
    priority: SUPPORT_PRIORITY_OPTIONS.some(([key]) => key === raw.priority) ? raw.priority : "medium",
    status: SUPPORT_STATUS_OPTIONS.some(([key]) => key === raw.status) ? raw.status : "new",
    actual: sharedSafeText(raw.actual || raw.description || ""),
    expected: sharedSafeText(raw.expected || ""),
    steps: sharedSafeText(raw.steps || ""),
    context: sharedSafeText(raw.context || ""),
    reporter: sharedSafeText(raw.reporter || "Игрок"),
    attachments: Array.isArray(raw.attachments)
      ? raw.attachments
          .filter((item) => item && (item.dataUrl || item.name))
          .map((item) => ({
            id: String(item.id || createSupportId()),
            name: sharedSafeText(item.name || "attachment"),
            type: sharedSafeText(item.type || "file"),
            size: safeNumber(item.size, 0),
            dataUrl: String(item.dataUrl || ""),
          }))
      : [],
    created_at: raw.created_at || now,
    updated_at: raw.updated_at || raw.created_at || now,
  };
}

function loadSupportTickets() {
  ensureSupportErrorCapture();

  const loaded = getSupportTicketsFromStorage().map(normalizeSupportTicket);
  SUPPORT_STATE.tickets = loaded;
  SUPPORT_STATE.loaded = true;
  SUPPORT_STATE.source = loaded.length ? "local" : "empty";

  if (!SUPPORT_STATE.selectedTicketId && loaded.length) {
    SUPPORT_STATE.selectedTicketId = loaded[0].id;
  }

  if (SUPPORT_STATE.selectedTicketId && !loaded.some((ticket) => ticket.id === SUPPORT_STATE.selectedTicketId)) {
    SUPPORT_STATE.selectedTicketId = loaded[0]?.id || "";
  }
}

function getSupportErrorLog() {
  try {
    const list = window[SUPPORT_ERROR_LOG_KEY];
    return Array.isArray(list) ? list.slice(-8) : [];
  } catch (_) {
    return [];
  }
}

function ensureSupportErrorCapture() {
  if (supportErrorCaptureBound || typeof window === "undefined") return;

  window[SUPPORT_ERROR_LOG_KEY] = Array.isArray(window[SUPPORT_ERROR_LOG_KEY])
    ? window[SUPPORT_ERROR_LOG_KEY]
    : [];

  const pushError = (entry) => {
    try {
      const list = window[SUPPORT_ERROR_LOG_KEY];
      list.push({
        created_at: new Date().toISOString(),
        ...entry,
      });
      while (list.length > 20) list.shift();
    } catch (_) {}
  };

  window.addEventListener("error", (event) => {
    pushError({
      type: "error",
      message: event.message || "window error",
      source: event.filename || "",
      line: event.lineno || "",
      column: event.colno || "",
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    pushError({
      type: "unhandledrejection",
      message: event.reason?.message || String(event.reason || "promise rejection"),
      stack: event.reason?.stack || "",
    });
  });

  supportErrorCaptureBound = true;
}

function captureSupportContext() {
  const currentSection = getActiveCabinetSectionRoot?.();
  const errors = getSupportErrorLog();
  const lines = [
    `Время: ${new Date().toISOString()}`,
    `Модуль кабинета: ${CABINET_STATE.activeTab || "unknown"}`,
    `DOM-секция: ${currentSection?.id || "unknown"}`,
    `Роль: ${getCurrentRole?.() || "unknown"}`,
    `Viewport: ${window.innerWidth || 0}×${window.innerHeight || 0}`,
    `Device pixel ratio: ${window.devicePixelRatio || 1}`,
    `User agent: ${navigator.userAgent || "unknown"}`,
  ];

  if (errors.length) lines.push(`Ошибок в журнале: ${errors.length}`);
  return lines.join("\n");
}

function getSupportDraftFromForm() {
  return {
    title: getEl("supportTitleInput")?.value || "",
    module: getEl("supportModuleSelect")?.value || "other",
    type: getEl("supportTypeSelect")?.value || "bug",
    priority: getEl("supportPrioritySelect")?.value || "medium",
    actual: getEl("supportActualInput")?.value || "",
    expected: getEl("supportExpectedInput")?.value || "",
    steps: getEl("supportStepsInput")?.value || "",
    context: getEl("supportContextInput")?.value || "",
  };
}

function clearSupportForm() {
  ["supportTitleInput", "supportActualInput", "supportExpectedInput", "supportStepsInput", "supportContextInput"].forEach((id) => {
    const el = getEl(id);
    if (el) el.value = "";
  });

  const moduleSelect = getEl("supportModuleSelect");
  if (moduleSelect) moduleSelect.value = CABINET_STATE.activeTab === "support" ? "other" : CABINET_STATE.activeTab;

  const typeSelect = getEl("supportTypeSelect");
  if (typeSelect) typeSelect.value = "bug";

  const prioritySelect = getEl("supportPrioritySelect");
  if (prioritySelect) prioritySelect.value = "medium";

  SUPPORT_STATE.draftAttachments = [];
}

function createSupportTicketFromForm() {
  const draft = getSupportDraftFromForm();
  const title = sharedSafeText(draft.title).trim();
  const actual = sharedSafeText(draft.actual).trim();

  if (!title && !actual) {
    showToast("Заполни название или описание проблемы");
    return;
  }

  const ticket = normalizeSupportTicket({
    ...draft,
    title: title || actual.slice(0, 80) || "Новый тикет",
    attachments: SUPPORT_STATE.draftAttachments,
    reporter: "Игрок",
  });

  const previous = SUPPORT_STATE.tickets;
  SUPPORT_STATE.tickets = [ticket, ...previous];
  if (!persistSupportTickets()) {
    SUPPORT_STATE.tickets = previous;
    return;
  }
  SUPPORT_STATE.selectedTicketId = ticket.id;
  SUPPORT_STATE.filters = {search:"",status:"all",priority:"all",module:"all"};
  SUPPORT_STATE.view = "saved";
  clearSupportForm();
  renderSupportTracker();

  emitCabinetHistory({
    category: "system",
    scope: "support",
    type: "support_ticket_created",
    action: "support_ticket_created",
    title: `Создан тикет: ${ticket.title}`,
    message: `${getSupportModuleLabel(ticket.module)} • ${getSupportPriorityLabel(ticket.priority)}`,
  });

  showToast("Отчёт сохранён в браузере");
}

function updateSupportTicket(ticketId, patch = {}) {
  const id = String(ticketId || "");
  const previous = SUPPORT_STATE.tickets;
  SUPPORT_STATE.tickets = previous.map((ticket) => {
    if (ticket.id !== id) return ticket;
    return normalizeSupportTicket({
      ...ticket,
      ...patch,
      updated_at: new Date().toISOString(),
    });
  });
  if (!persistSupportTickets()) SUPPORT_STATE.tickets = previous;
}

function deleteSupportTicket(ticketId) {
  const id = String(ticketId || "");
  const ticket = SUPPORT_STATE.tickets.find((entry) => entry.id === id);
  if (!ticket) return;

  const ok = window.confirm(`Удалить отчёт «${ticket.title}»?`);
  if (!ok) return;

  const previous = SUPPORT_STATE.tickets;
  SUPPORT_STATE.tickets = previous.filter(entry => entry.id !== id);
  if (!persistSupportTickets()) {
    SUPPORT_STATE.tickets = previous;
    return;
  }
  SUPPORT_STATE.selectedTicketId = SUPPORT_STATE.tickets[0]?.id || "";
  renderSupportTracker();
  showToast("Тикет удалён");
}

function getFilteredSupportTickets() {
  const query = sharedSafeText(SUPPORT_STATE.filters.search).toLowerCase().replace(/ё/g, "е").trim();
  const status = SUPPORT_STATE.filters.status || "all";
  const priority = SUPPORT_STATE.filters.priority || "all";
  const moduleName = SUPPORT_STATE.filters.module || "all";

  return SUPPORT_STATE.tickets.filter((ticket) => {
    if (status !== "all" && ticket.status !== status) return false;
    if (priority !== "all" && ticket.priority !== priority) return false;
    if (moduleName !== "all" && ticket.module !== moduleName) return false;

    if (query) {
      const haystack = [
        ticket.title,
        ticket.actual,
        ticket.expected,
        ticket.steps,
        ticket.context,
        ticket.reporter,
        getSupportModuleLabel(ticket.module),
        getSupportTypeLabel(ticket.type),
        getSupportPriorityLabel(ticket.priority),
        getSupportStatusLabel(ticket.status),
      ].join(" ").toLowerCase().replace(/ё/g, "е");
      return haystack.includes(query);
    }

    return true;
  });
}

function renderSupportOptions(options, selected) {
  return options.map(([value, label]) => `
    <option value="${escapeHtml(value)}" ${selected === value ? "selected" : ""}>${escapeHtml(label)}</option>
  `).join("");
}

function renderSupportAttachmentPreview(attachments = [], prefix = "support-attachment") {
  if (!attachments.length) {
    return `<div class="support-attachment-empty">Скриншотов пока нет.</div>`;
  }

  return attachments.map((attachment) => `
    <div class="support-attachment-card">
      ${attachment.dataUrl && String(attachment.type || "").startsWith("image/")
        ? `<img src="${escapeHtml(attachment.dataUrl)}" alt="${escapeHtml(attachment.name)}">`
        : `<div class="support-attachment-file">📎</div>`}
      <div>
        <strong>${escapeHtml(attachment.name || "attachment")}</strong>
        <span>${escapeHtml(formatBytes(attachment.size || 0))}</span>
      </div>
      ${prefix === "draft"
        ? `<button class="support-attachment-remove" type="button" data-support-remove-draft-attachment="${escapeHtml(attachment.id)}">×</button>`
        : ""}
    </div>
  `).join("");
}

function renderSupportTicketRow(ticket) {
  return `
    <button
      class="support-ticket-row ${SUPPORT_STATE.selectedTicketId === ticket.id ? "active" : ""}"
      type="button"
      data-support-ticket-id="${escapeHtml(ticket.id)}"
    >
      <span class="support-ticket-priority support-ticket-priority-${escapeHtml(ticket.priority)}">${escapeHtml(getSupportPriorityLabel(ticket.priority))}</span>
      <strong>${escapeHtml(ticket.title || "Без названия")}</strong>
      <small>${escapeHtml(getSupportModuleLabel(ticket.module))} • ${escapeHtml(getSupportStatusLabel(ticket.status))} • ${escapeHtml(formatDateTime(ticket.updated_at || ticket.created_at))}</small>
      <em>${escapeHtml(getSupportTypeLabel(ticket.type))}</em>
    </button>
  `;
}

function renderSupportTicketDetails(ticket) {
  if (!ticket) {
    return `
      <aside class="cabinet-block support-detail-panel support-detail-empty">
        <div class="support-empty-icon">🛠️</div>
        <h3>Выбери тикет</h3>
        <p class="muted">Здесь будет полный отчёт: описание, ожидание, шаги, скриншоты и системный контекст.</p>
      </aside>
    `;
  }

  return `
    <aside class="cabinet-block support-detail-panel" tabindex="-1">
      <div class="support-detail-head">
        <div>
          <div class="support-kicker">Отчёт</div>
          <h3>${escapeHtml(ticket.title)}</h3>
          <p>${escapeHtml(getSupportModuleLabel(ticket.module))} • ${escapeHtml(getSupportTypeLabel(ticket.type))}</p>
        </div>
        <span class="support-ticket-priority support-ticket-priority-${escapeHtml(ticket.priority)}">${escapeHtml(getSupportPriorityLabel(ticket.priority))}</span>
      </div>

      <div class="support-detail-controls">
        <label>
          <span>Статус</span>
          <select id="supportDetailStatusSelect" data-support-update-ticket="${escapeHtml(ticket.id)}" data-support-update-field="status">
            ${renderSupportOptions(SUPPORT_STATUS_OPTIONS, ticket.status)}
          </select>
        </label>
        <label>
          <span>Приоритет</span>
          <select id="supportDetailPrioritySelect" data-support-update-ticket="${escapeHtml(ticket.id)}" data-support-update-field="priority">
            ${renderSupportOptions(SUPPORT_PRIORITY_OPTIONS, ticket.priority)}
          </select>
        </label>
      </div>

      <div class="support-detail-meta">
        <span>Автор: <strong>${escapeHtml(ticket.reporter || "—")}</strong></span>
        <span>Создан: <strong>${escapeHtml(formatDateTime(ticket.created_at))}</strong></span>
        <span>Обновлён: <strong>${escapeHtml(formatDateTime(ticket.updated_at))}</strong></span>
        <span>Скрины: <strong>${escapeHtml(String(ticket.attachments?.length || 0))}</strong></span>
      </div>

      <div class="support-detail-block">
        <h4>Что сломано</h4>
        <p>${escapeHtml(ticket.actual || "Не заполнено")}</p>
      </div>

      <div class="support-detail-block">
        <h4>Как должно быть</h4>
        <p>${escapeHtml(ticket.expected || "Не заполнено")}</p>
      </div>

      <div class="support-detail-block">
        <h4>Шаги воспроизведения</h4>
        <pre>${escapeHtml(ticket.steps || "Не заполнено")}</pre>
      </div>

      <details class="support-context-drawer">
        <summary>Системный отчёт</summary>
        <pre>${escapeHtml(ticket.context || "Отчёт не приложен")}</pre>
      </details>

      <div class="support-detail-block">
        <h4>Скриншоты / вложения</h4>
        <div class="support-attachment-grid">${renderSupportAttachmentPreview(ticket.attachments || [])}</div>
      </div>

      <div class="support-detail-actions">
        <button class="btn" type="button" data-support-export-ticket="${escapeHtml(ticket.id)}">Экспорт JSON</button>
        <button class="btn btn-danger" type="button" data-support-delete-ticket="${escapeHtml(ticket.id)}">Удалить</button>
      </div>
    </aside>
  `;
}

function renderSupportTracker() {
  const container = getEl("cabinet-support");
  if (!container) return;

  ensureSupportErrorCapture();
  if (!SUPPORT_STATE.loaded) loadSupportTickets();

  const draft = getSupportDraftFromForm();
  const reportOpen = container.querySelector(".support-report")?.open;
  const search = getEl("supportSearchInput");
  const searchCaret = search && document.activeElement === search ? search.selectionStart : null;
  const filtered = getFilteredSupportTickets();
  const selected = filtered.find(ticket => ticket.id === SUPPORT_STATE.selectedTicketId) || filtered[0] || null;
  const saved = SUPPORT_STATE.view === "saved";

  if (selected && selected.id !== SUPPORT_STATE.selectedTicketId) {
    SUPPORT_STATE.selectedTicketId = selected.id;
  }

  container.innerHTML = `
    <section class="support-shell" data-view="${saved ? "saved" : "create"}">
      <div class="cabinet-block support-hero">
        <div class="support-hero-copy">
          <h2>Поддержка</h2>
          <p>Отчёты хранятся в этом браузере. Чтобы поделиться отчётом, скачайте его и отправьте вручную.</p>
        </div>
      </div>

      <div class="support-switch" role="group" aria-label="Разделы поддержки">
        <button type="button" data-support-view="create" aria-pressed="${!saved}">Новый отчёт</button>
        <button type="button" data-support-view="saved" aria-pressed="${saved}">Сохранённые · ${SUPPORT_STATE.tickets.length}</button>
      </div>
      <div class="support-layout">
        <main class="support-main">
          <section class="cabinet-block support-create-panel">
            <div class="support-panel-head">
              <div>
                <h3>Что произошло?</h3>
              </div>
            </div>

            <div class="support-form-grid">
              <label class="support-field support-full-span">
                <span>Название</span>
                <input id="supportTitleInput" type="text" placeholder="Например, карта не открывается" value="${escapeHtml(draft.title)}">
              </label>

              <label class="support-field">
                <span>Модуль</span>
                <select id="supportModuleSelect">
                  ${renderSupportOptions(SUPPORT_MODULE_OPTIONS, draft.module)}
                </select>
              </label>

              <label class="support-field">
                <span>Тип</span>
                <select id="supportTypeSelect">
                  ${renderSupportOptions(SUPPORT_TYPE_OPTIONS, draft.type)}
                </select>
              </label>

              <label class="support-field">
                <span>Приоритет</span>
                <select id="supportPrioritySelect">
                  ${renderSupportOptions(SUPPORT_PRIORITY_OPTIONS, draft.priority)}
                </select>
              </label>

              <label class="support-field support-full-span">
                <span>Описание проблемы</span>
                <textarea id="supportActualInput" rows="4" placeholder="Опиши фактическое поведение. Можно вставить ошибку из консоли.">${escapeHtml(draft.actual)}</textarea>
              </label>

              <label class="support-field support-full-span">
                <span>Как должно быть</span>
                <textarea id="supportExpectedInput" rows="3" placeholder="Опиши ожидаемое поведение.">${escapeHtml(draft.expected)}</textarea>
              </label>

              <label class="support-field support-full-span">
                <span>Шаги воспроизведения</span>
                <textarea id="supportStepsInput" rows="4" placeholder="1. Открыть...\n2. Нажать...\n3. Получить...">${escapeHtml(draft.steps)}</textarea>
              </label>

              <details class="support-report support-full-span" ${reportOpen || draft.context ? "open" : ""}>
                <summary>Системный отчёт</summary>
                <label class="support-field">
                  <textarea id="supportContextInput" aria-label="Системный отчёт" rows="4" placeholder="Можно заполнить автоматически.">${escapeHtml(draft.context)}</textarea>
                </label>
                <button class="btn" type="button" id="supportCaptureContextBtn">Снять отчёт</button>
              </details>
            </div>

            <div class="support-upload-strip">
              <div>
                <strong>Скриншот / вложение</strong>
              </div>
              <label class="btn support-file-button">
                📎 Приложить файл
                <input id="supportAttachmentInput" type="file" accept="image/*,.txt,.json" hidden>
              </label>
            </div>

            <div class="support-attachment-grid support-draft-attachments">
              ${renderSupportAttachmentPreview(SUPPORT_STATE.draftAttachments, "draft")}
            </div>

            <div class="support-create-actions">
              <button class="btn btn-primary" type="button" id="supportCreateTicketBtn">Сохранить отчёт</button>
              <button class="btn" type="button" id="supportClearFormBtn">Очистить форму</button>
            </div>
          </section>

          <section class="cabinet-block support-list-panel">
            <div class="support-panel-head">
              <div>
                <h3>Сохранённые отчёты</h3>
              </div>
              <button class="btn" type="button" id="supportExportAllBtn">Скачать все · JSON</button>
            </div>

            <div class="support-filter-grid">
              <label>
                <span>Поиск</span>
                <input id="supportSearchInput" type="search" value="${escapeHtml(SUPPORT_STATE.filters.search || "")}" placeholder="модуль, ошибка, описание...">
              </label>
              <details class="support-options" ${container.querySelector(".support-options")?.open ? "open" : ""}>
                <summary>Фильтры${["status","priority","module"].some(k => SUPPORT_STATE.filters[k] && SUPPORT_STATE.filters[k] !== "all") ? " · активны" : ""}</summary>
              <label>
                <span>Статус</span>
                <select id="supportStatusFilter">
                  <option value="all">Все статусы</option>
                  ${renderSupportOptions(SUPPORT_STATUS_OPTIONS, SUPPORT_STATE.filters.status)}
                </select>
              </label>
              <label>
                <span>Приоритет</span>
                <select id="supportPriorityFilter">
                  <option value="all">Любой</option>
                  ${renderSupportOptions(SUPPORT_PRIORITY_OPTIONS, SUPPORT_STATE.filters.priority)}
                </select>
              </label>
              <label>
                <span>Модуль</span>
                <select id="supportModuleFilter">
                  <option value="all">Все модули</option>
                  ${renderSupportOptions(SUPPORT_MODULE_OPTIONS, SUPPORT_STATE.filters.module)}
                </select>
              </label>
              </details>
            </div>

            <div class="support-ticket-list">
              ${filtered.length
                ? filtered.map(renderSupportTicketRow).join("")
                : `<div class="support-empty-list">${SUPPORT_STATE.tickets.length ? "По этим фильтрам ничего не найдено." : "Сохранённых отчётов пока нет."}</div>`}
            </div>
          </section>
        </main>

        ${saved && selected ? renderSupportTicketDetails(selected) : ""}
      </div>
    </section>
  `;

  bindSupportActions();
  if (searchCaret !== null) {
    const field = getEl("supportSearchInput");
    field.focus({ preventScroll: true });
    field.setSelectionRange(searchCaret, searchCaret);
  }
}

function supportDownloadJson(filename, payload) {
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch (error) {
    console.warn("Support export failed", error);
    showToast("Не удалось экспортировать JSON");
  }
}

function bindSupportActions() {
  document.querySelectorAll("[data-support-view]").forEach(button => {
    button.onclick = () => {
      SUPPORT_STATE.view = button.dataset.supportView;
      renderSupportTracker();
      document.querySelector('[data-support-view][aria-pressed="true"]')?.focus({preventScroll:true});
    };
  });
  const createBtn = getEl("supportCreateTicketBtn");
  if (createBtn && createBtn.dataset.boundSupportCreate !== "1") {
    createBtn.dataset.boundSupportCreate = "1";
    createBtn.addEventListener("click", createSupportTicketFromForm);
  }

  const clearBtn = getEl("supportClearFormBtn");
  if (clearBtn && clearBtn.dataset.boundSupportClear !== "1") {
    clearBtn.dataset.boundSupportClear = "1";
    clearBtn.addEventListener("click", () => {
      clearSupportForm();
      renderSupportTracker();
    });
  }

  const captureBtn = getEl("supportCaptureContextBtn");
  if (captureBtn && captureBtn.dataset.boundSupportCapture !== "1") {
    captureBtn.dataset.boundSupportCapture = "1";
    captureBtn.addEventListener("click", () => {
      const target = getEl("supportContextInput");
      if (target) target.value = captureSupportContext();
      showToast("Системный отчёт заполнен");
    });
  }

  const attachmentInput = getEl("supportAttachmentInput");
  if (attachmentInput && attachmentInput.dataset.boundSupportAttachment !== "1") {
    attachmentInput.dataset.boundSupportAttachment = "1";
    attachmentInput.addEventListener("change", () => {
      const file = attachmentInput.files?.[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = () => {
        SUPPORT_STATE.draftAttachments.push({
          id: createSupportId(),
          name: file.name,
          type: file.type || "file",
          size: file.size || 0,
          dataUrl: String(reader.result || ""),
        });
        renderSupportTracker();
      };
      reader.onerror = () => showToast("Не удалось прочитать файл");
      reader.readAsDataURL(file);
    });
  }

  document.querySelectorAll("[data-support-remove-draft-attachment]").forEach((btn) => {
    if (btn.dataset.boundSupportRemoveDraft === "1") return;
    btn.dataset.boundSupportRemoveDraft = "1";
    btn.addEventListener("click", () => {
      SUPPORT_STATE.draftAttachments = SUPPORT_STATE.draftAttachments.filter(
        (item) => item.id !== btn.dataset.supportRemoveDraftAttachment
      );
      renderSupportTracker();
    });
  });

  document.querySelectorAll("[data-support-ticket-id]").forEach((btn) => {
    if (btn.dataset.boundSupportTicketSelect === "1") return;
    btn.dataset.boundSupportTicketSelect = "1";
    btn.addEventListener("click", () => {
      SUPPORT_STATE.selectedTicketId = btn.dataset.supportTicketId || "";
      renderSupportTracker();
      if (window.matchMedia("(max-width: 1180px)").matches) {
        const panel = document.querySelector("#cabinet-support .support-detail-panel");
        panel?.focus({ preventScroll: true });
        panel?.scrollIntoView({ block: "start" });
      }
    });
  });

  ["supportSearchInput", "supportStatusFilter", "supportPriorityFilter", "supportModuleFilter"].forEach((id) => {
    const el = getEl(id);
    if (!el || el.dataset.boundSupportFilter === "1") return;
    el.dataset.boundSupportFilter = "1";
    el.addEventListener("input", () => {
      SUPPORT_STATE.filters.search = getEl("supportSearchInput")?.value || "";
      SUPPORT_STATE.filters.status = getEl("supportStatusFilter")?.value || "all";
      SUPPORT_STATE.filters.priority = getEl("supportPriorityFilter")?.value || "all";
      SUPPORT_STATE.filters.module = getEl("supportModuleFilter")?.value || "all";
      renderSupportTracker();
    });
    el.addEventListener("change", () => {
      SUPPORT_STATE.filters.search = getEl("supportSearchInput")?.value || "";
      SUPPORT_STATE.filters.status = getEl("supportStatusFilter")?.value || "all";
      SUPPORT_STATE.filters.priority = getEl("supportPriorityFilter")?.value || "all";
      SUPPORT_STATE.filters.module = getEl("supportModuleFilter")?.value || "all";
      renderSupportTracker();
    });
  });

  document.querySelectorAll("[data-support-update-ticket]").forEach((select) => {
    if (select.dataset.boundSupportUpdate === "1") return;
    select.dataset.boundSupportUpdate = "1";
    select.addEventListener("change", () => {
      const ticketId = select.dataset.supportUpdateTicket;
      const field = select.dataset.supportUpdateField;
      if (!ticketId || !field) return;
      updateSupportTicket(ticketId, { [field]: select.value });
      renderSupportTracker();
    });
  });

  document.querySelectorAll("[data-support-delete-ticket]").forEach((btn) => {
    if (btn.dataset.boundSupportDelete === "1") return;
    btn.dataset.boundSupportDelete = "1";
    btn.addEventListener("click", () => deleteSupportTicket(btn.dataset.supportDeleteTicket));
  });

  document.querySelectorAll("[data-support-export-ticket]").forEach((btn) => {
    if (btn.dataset.boundSupportExport === "1") return;
    btn.dataset.boundSupportExport = "1";
    btn.addEventListener("click", () => {
      const ticket = SUPPORT_STATE.tickets.find((entry) => entry.id === btn.dataset.supportExportTicket);
      if (!ticket) return;
      supportDownloadJson(`dnd-trader-ticket-${ticket.id}.json`, ticket);
    });
  });

  const exportAllBtn = getEl("supportExportAllBtn");
  if (exportAllBtn && exportAllBtn.dataset.boundSupportExportAll !== "1") {
    exportAllBtn.dataset.boundSupportExportAll = "1";
    exportAllBtn.addEventListener("click", () => {
      supportDownloadJson("dnd-trader-support-tickets.json", SUPPORT_STATE.tickets);
    });
  }
}


function renderProjectSupportTab() {
  const container = getEl("cabinet-project");
  if (!container) return;

  const modules = [
    {tab:"traders", title:"Торговцы", text:"Сравните цены и соберите снаряжение для похода."},
    {tab:"inventory", title:"Инвентарь", text:"Проверьте содержимое рюкзака и экипировку."},
    {tab:"lss", title:"Персонаж", text:"Откройте лист героя, его умения и ресурсы."},
    {tab:"masterroom", title:"Master Room", text:"Соберите партию за столом и начните бой."},
    {tab:"bestiari", title:"Энциклопедия", text:"Найдите заклинание, существо или правило."},
    {tab:"map", title:"Карта", text:"Отметьте места встреч и маршруты партии."},
  ];
  const done = [
    "Торговля и репутация у торговцев",
    "Лист персонажа, инвентарь и экипировка",
    "Карта, заметки, история и задания",
    "Энциклопедия и бестиарий",
  ];
  const next = [
    "Упростить управление боем для мастера и игроков",
    "Показывать подсказки для игровых эффектов",
    "Согласовать умения в справочнике, листе героя и бою",
    "Проверить и дополнить описания предметов и существ",
  ];

  container.innerHTML = `
    <section class="project-ref-shell" data-cabinet-anchor-section="О проекте">
      <div class="project-ref-hero">
        <div class="project-ref-hero-main">
          <div class="project-ref-hero-copy">
            <h2>О D&D Trader</h2>
            <p>Кабинет партии для D&D. Здесь можно вести персонажа и снаряжение, а в Master Room — собрать стол и провести бой.</p>
          </div>
        </div>
        <aside class="project-ref-support-card">
          <h3>Поддержать проект</h3>
          <div class="project-ref-action-row">
            <a
              class="btn btn-primary project-ref-action-primary"
              href="https://boosty.to/dnd_trader_undersuni"
              target="_blank"
              rel="noreferrer"
            >
              Открыть Boosty ↗
            </a>
          </div>
        </aside>
      </div>

      <div class="project-ref-modules" data-cabinet-anchor-section="Модули">
        ${modules.map((module) => `
          <button type="button" class="project-ref-module-card" data-project-go="${escapeHtml(module.tab)}">
            <span class="project-ref-module-icon">${cabinetIcon(module.tab)}</span>
            <span class="project-copy"><strong>${escapeHtml(module.title)} →</strong>
            <span>${escapeHtml(module.text)}</span></span>
          </button>
        `).join("")}
      </div>

      <details class="project-ref-panel project-ref-roadmap-disclosure" data-cabinet-anchor-section="Дорожная карта">
      <summary>Дорожная карта</summary>
      <div class="project-ref-roadmap">
        <section class="project-ref-panel project-ref-roadmap-panel">
          <div class="project-ref-section-head">
            <div>

              <h3>Куда движется проект</h3>
            </div>
            <span class="project-ref-pill">В разработке</span>
          </div>
          <div class="project-ref-steps">
            <div class="project-ref-step project-ref-step-done">
              <span>1</span>
              <strong>Основа</strong>
              <small>Торговля, кабинет, базовые модули</small>
            </div>
            <div class="project-ref-step project-ref-step-active">
              <span>2</span>
              <strong>Развитие</strong>
              <small>Master Room, персонаж, бой и карта</small>
            </div>
            <div class="project-ref-step">
              <span>3</span>
              <strong>Интеграции</strong>
              <small>Связки данных, импорт, источники</small>
            </div>
            <div class="project-ref-step">
              <span>4</span>
              <strong>Сообщество</strong>
              <small>Столы, права, обмен, совместная игра</small>
            </div>
            <div class="project-ref-step">
              <span>5</span>
              <strong>Мир и PvP</strong>
              <small>События, аукционы, арены</small>
            </div>
          </div>
        </section>

        <section class="project-ref-panel project-ref-list-panel">
          <div class="project-ref-section-head project-ref-section-head-compact">
            <h3>Что уже реализовано</h3>
          </div>
          <ul class="project-ref-check-list">
            ${done.map((item) => `<li><span>✓</span>${escapeHtml(item)}</li>`).join("")}
          </ul>
        </section>

        <section class="project-ref-panel project-ref-list-panel">
          <div class="project-ref-section-head project-ref-section-head-compact">
            <h3>Что дальше</h3>
          </div>
          <ul class="project-ref-next-list">
            ${next.map((item) => `<li><span>✦</span>${escapeHtml(item)}</li>`).join("")}
          </ul>
        </section>
      </div>

      </details>
      <div class="project-ref-footer-actions" data-cabinet-anchor-section="Связь и поддержка">
        <button type="button" class="btn btn-secondary" data-cabinet-tab="support">Поддержка</button>
        <button type="button" class="btn btn-secondary" data-cabinet-tab="history">История</button>
      </div>
    </section>
  `;

  container.querySelectorAll("[data-project-go], [data-cabinet-tab]").forEach(button => {
    button.onclick = () => {
      const tab = button.dataset.projectGo || button.dataset.cabinetTab;
      if (tab === "traders") closeCabinet();
      else if (tab) switchCabinetTab(tab);
    };
  });
}

// ------------------------------------------------------------
// 📚 CODEX / ENCYCLOPEDIA
// ------------------------------------------------------------
const CODEX_CATEGORY_LABELS = {
  all: "Всё",
  monsters: "Монстры",
  gods: "Боги",
  lore: "Лор",
  spells: "Заклинания",
  items: "Предметы",
  classes: "Классы",
  factions: "Фракции",
};

const CODEX_ENTRIES = [
  {
    id: "monster-goblin",
    category: "monsters",
    title: "Гоблин",
    subtitle: "Мелкий рейдер и разведчик",
    tags: ["монстр", "гуманоид", "низкий CR"],
    summary: "Хитрый слабый противник, опасен числом, засадами и мобильностью.",
    body: [
      "Гоблины хороши как ранние противники и как живая часть мира: разведчики, мародёры, слуги сильных вождей.",
      "Для игрока это удобный пример существа, о котором полезно помнить: быстрый, трусливый, но неприятный при численном преимуществе.",
    ],
    hooks: ["Тактика: засады и отход", "Связь: банды, лагеря, пещеры"],
  },
  {
    id: "god-mystra",
    category: "gods",
    title: "Мистра",
    subtitle: "Богиня магии",
    tags: ["бог", "магия", "Забытые Королевства"],
    summary: "Одна из ключевых фигур мира, если кампания касается волшебства, арканума и магических катастроф.",
    body: [
      "Полезна как лорная точка входа в темы арканной магии, плетения и отношения мира к колдунам и волшебникам.",
      "Даже если потом база будет тянуться с бэка, модуль уже должен уметь хранить краткое описание, развёрнутый текст и связанные сущности.",
    ],
    hooks: ["Связанные темы: плетение", "Полезно для магов и сюжетов о магии"],
  },
  {
    id: "lore-spellplague",
    category: "lore",
    title: "Магическая Чума",
    subtitle: "Крупное катастрофическое событие мира",
    tags: ["событие", "катастрофа", "история мира"],
    summary: "Пример лорной записи о важном событии с влиянием на магию, историю и географию.",
    body: [
      "Такие статьи нужны не только ради текста, но и чтобы игрок мог быстро понять контекст мира без копания в внешних источниках.",
      "В будущем сюда логично подтянуть связанные места, богов, заклинания и последствия для кампании.",
    ],
    hooks: ["Связать с богами", "Связать с магией и локациями"],
  },
  {
    id: "spell-fireball",
    category: "spells",
    title: "Огненный шар",
    subtitle: "Классическая арканная взрывная магия",
    tags: ["заклинание", "3 круг", "урон огнём"],
    summary: "Образец карточки заклинания для будущей связки LSS, предметов и энциклопедии.",
    body: [
      "Пока это справочная запись, но потом такие записи можно подтягивать из БД по ID и показывать в чарнике, предметах и торговле.",
      "Важно, чтобы модуль уже сейчас умел разделять краткое описание и полную справку.",
    ],
    hooks: ["Школа: воплощение", "Тип урона: огонь"],
  },
  {
    id: "item-bag-of-holding",
    category: "items",
    title: "Сумка хранения",
    subtitle: "Знаковый магический предмет",
    tags: ["предмет", "утилита", "магия"],
    summary: "Пример записи предмета для будущей общей базы знаний по шмоту и магическим вещам.",
    body: [
      "Такие записи потом логично связать с инвентарём, торговцами и чарником, чтобы предмет можно было открыть и как объект, и как справочную статью.",
    ],
    hooks: ["Связать с торговлей", "Связать с инвентарём"],
  },
  {
    id: "class-wizard",
    category: "classes",
    title: "Волшебник",
    subtitle: "Арканный подготовленный заклинатель",
    tags: ["класс", "интеллект", "магия"],
    summary: "Шаблон записи класса: краткая роль, основная характеристика и сильные стороны.",
    body: [
      "Нужен не только для справки, но и как основа для будущего конструктора чарника: выбор класса, архетипов и рекомендаций.",
    ],
    hooks: ["Осн. характеристика: интеллект", "Связать с подклассами и спеллами"],
  },
  {
    id: "faction-harpers",
    category: "factions",
    title: "Арфисты",
    subtitle: "Тайная сеть агентов и идеалистов",
    tags: ["фракция", "организация", "сюжет"],
    summary: "Пример записи фракции, чтобы модуль не ограничивался только монстрами и предметами.",
    body: [
      "Фракции важны для квестов, лора, контактов и политических линий кампании.",
    ],
    hooks: ["Связать с NPC", "Связать с событиями и городами"],
  },
];

function ensureCodexStateDefaults() {
  CODEX_STATE.query ??= "";
  CODEX_STATE.category ??= "all";

  if (!CODEX_STATE.selectedId || !CODEX_ENTRIES.some((entry) => entry.id === CODEX_STATE.selectedId)) {
    CODEX_STATE.selectedId = CODEX_ENTRIES[0]?.id || "";
  }
}

function getFilteredCodexEntries() {
  ensureCodexStateDefaults();

  const query = CODEX_STATE.query.trim().toLowerCase();
  const category = CODEX_STATE.category;

  return CODEX_ENTRIES.filter((entry) => {
    if (category !== "all" && entry.category !== category) return false;
    if (!query) return true;

    const haystack = [
      entry.title,
      entry.subtitle,
      entry.summary,
      ...(entry.tags || []),
      ...(entry.body || []),
    ]
      .join(" ")
      .toLowerCase();

    return haystack.includes(query);
  });
}

function getSelectedCodexEntry(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  return entries.find((entry) => entry.id === CODEX_STATE.selectedId) || entries[0];
}

function renderCodex() {
  ensureCodexStateDefaults();

  const container = getEl("cabinet-codex");
  if (!container) return;

  const entries = getFilteredCodexEntries();
  const selected = getSelectedCodexEntry(entries);
  if (selected) CODEX_STATE.selectedId = selected.id;

  const categoryButtons = Object.entries(CODEX_CATEGORY_LABELS)
    .map(([key, label]) => {
      const active = CODEX_STATE.category === key ? "active" : "";
      return `
        <button
          class="btn ${active}"
          type="button"
          data-codex-category="${escapeHtml(key)}"
        >
          ${escapeHtml(label)}
        </button>
      `;
    })
    .join("");

  const listHtml = entries.length
    ? entries
        .map((entry) => {
          const active = selected?.id === entry.id ? "active" : "";
          const tagHtml = (entry.tags || [])
            .slice(0, 3)
            .map((tag) => `<span class="quality-badge">${escapeHtml(tag)}</span>`)
            .join("");

          return `
            <button
              type="button"
              class="btn ${active}"
              data-codex-entry="${escapeHtml(entry.id)}"
              style="width:100%; justify-content:flex-start; text-align:left; padding:10px 12px; border-radius:12px;"
            >
              <div style="display:flex; flex-direction:column; gap:6px; width:100%;">
                <div style="font-weight:800;">${escapeHtml(entry.title)}</div>
                <div class="muted">${escapeHtml(entry.subtitle || "")}</div>
                <div class="trader-meta">${tagHtml}</div>
              </div>
            </button>
          `;
        })
        .join("")
    : `
      <div class="cabinet-block">
        <p>Ничего не найдено. Попробуй другой запрос или категорию.</p>
      </div>
    `;

  const detailHtml = selected
    ? `
      <div class="cabinet-block">
        <div class="flex-between" style="align-items:flex-start; gap:12px; flex-wrap:wrap;">
          <div>
            <h3 style="margin:0 0 6px 0;">${escapeHtml(selected.title)}</h3>
            <div class="muted">${escapeHtml(selected.subtitle || "")}</div>
          </div>
          <div class="trader-meta">
            <span class="meta-item">Категория: ${escapeHtml(CODEX_CATEGORY_LABELS[selected.category] || selected.category)}</span>
          </div>
        </div>

        <div class="lss-rich-block" style="margin-top:12px;">
          <p>${escapeHtml(selected.summary || "")}</p>
        </div>

        ${(selected.body || [])
          .map((paragraph) => `<div class="lss-rich-block" style="margin-top:10px;"><p>${escapeHtml(paragraph)}</p></div>`)
          .join("")}

        ${(selected.hooks || []).length
          ? `
            <div class="cabinet-block" style="margin-top:12px;">
              <h4 style="margin:0 0 10px 0;">Связанные направления</h4>
              <div class="trader-meta">
                ${selected.hooks
                  .map((hook) => `<span class="meta-item">${escapeHtml(hook)}</span>`)
                  .join("")}
              </div>
            </div>
          `
          : ""}
      </div>
    `
    : `
      <div class="cabinet-block">
        <p>Выбери запись слева, чтобы открыть подробности.</p>
      </div>
    `;

  container.innerHTML = `
    <div class="cabinet-block" style="margin-bottom:12px;">
      <div class="flex-between" style="align-items:flex-start; gap:12px; flex-wrap:wrap;">
        <div>
          <h3 style="margin:0 0 6px 0;">📚 Энциклопедия мира</h3>
          <div class="muted">
            Каркас общей базы знаний по D&D: монстры, боги, события, предметы, заклинания, классы и фракции.
          </div>
        </div>
        <div class="trader-meta">
          <span class="meta-item">Записей: ${entries.length}</span>
          <span class="meta-item">Категория: ${escapeHtml(CODEX_CATEGORY_LABELS[CODEX_STATE.category] || "Всё")}</span>
        </div>
      </div>
    </div>

    <div class="cabinet-block" style="margin-bottom:12px;">
      <div class="collection-toolbar compact-collection-toolbar" style="gap:10px;">
        <div class="filter-group" style="min-width:260px; flex:1 1 260px;">
          <label>Поиск по базе знаний</label>
          <input id="codexSearchInput" type="text" placeholder="Монстр, бог, предмет, заклинание..." value="${escapeHtml(CODEX_STATE.query)}">
        </div>
        <div class="cart-buttons" style="align-items:flex-end; gap:8px; flex-wrap:wrap;">
          ${categoryButtons}
        </div>
      </div>
    </div>

    <div class="profile-grid" style="align-items:start; grid-template-columns:minmax(280px, 0.95fr) minmax(0, 1.55fr);">
      <div class="cabinet-block" style="display:flex; flex-direction:column; gap:8px; min-height:100%;">
        ${listHtml}
      </div>
      <div>${detailHtml}</div>
    </div>
  `;

  bindCodexActions();
}

function bindCodexActions() {
  const searchInput = getEl("codexSearchInput");
  if (searchInput && searchInput.dataset.boundCodexSearch !== "1") {
    searchInput.dataset.boundCodexSearch = "1";
    searchInput.addEventListener("input", () => {
      CODEX_STATE.query = searchInput.value || "";
      renderCodex();
    });
  }

  document.querySelectorAll("[data-codex-category]").forEach((btn) => {
    if (btn.dataset.boundCodexCategory === "1") return;
    btn.dataset.boundCodexCategory = "1";
    btn.addEventListener("click", () => {
      CODEX_STATE.category = btn.dataset.codexCategory || "all";
      const entries = getFilteredCodexEntries();
      CODEX_STATE.selectedId = entries[0]?.id || "";
      renderCodex();
    });
  });

  document.querySelectorAll("[data-codex-entry]").forEach((btn) => {
    if (btn.dataset.boundCodexEntry === "1") return;
    btn.dataset.boundCodexEntry = "1";
    btn.addEventListener("click", () => {
      CODEX_STATE.selectedId = btn.dataset.codexEntry || "";
      renderCodex();
    });
  });
}

// ------------------------------------------------------------
// 🎒 INVENTORY
// ------------------------------------------------------------
const EQUIPMENT_SLOT_CONFIG = [
  { key: "main_hand", label: "Основная рука", icon: "🗡", aliases: ["main_hand", "weapon", "main hand"] },
  { key: "off_hand", label: "Вторая рука", icon: "🛡", aliases: ["off_hand", "off hand", "shield"] },
  { key: "ranged", label: "Дальний бой", icon: "🏹", aliases: ["ranged", "bow", "crossbow"] },
  { key: "head", label: "Голова", icon: "⛑", aliases: ["head", "helmet", "helm", "hat"] },
  { key: "cloak", label: "Плащ", icon: "🧥", aliases: ["cloak", "cape"] },
  { key: "chest", label: "Броня", icon: "🛡", aliases: ["chest", "armor", "body", "torso"] },
  { key: "gloves", label: "Перчатки", icon: "🧤", aliases: ["gloves", "hands", "gauntlets"] },
  { key: "boots", label: "Обувь", icon: "🥾", aliases: ["boots", "feet", "shoes"] },
  { key: "belt", label: "Пояс", icon: "▣", aliases: ["belt", "waist", "пояс", "ремень"] },
  { key: "amulet", label: "Амулет", icon: "📿", aliases: ["amulet", "neck"] },
  { key: "ring_1", label: "Кольцо 1", icon: "💍", aliases: ["ring", "ring_1", "ring1"] },
  { key: "ring_2", label: "Кольцо 2", icon: "💍", aliases: ["ring", "ring_2", "ring2"] },
  { key: "quiver", label: "Колчан / стрелы", icon: "➶", aliases: ["quiver", "arrows", "arrow", "bolt", "ammo", "колчан", "стрелы", "болты"] },
  { key: "instrument", label: "Инструмент", icon: "🛠", aliases: ["tool", "instrument", "tools", "инструмент"] },
  { key: "quick_1", label: "Быстрый слот 1", icon: "🧪", aliases: ["quick_1", "quick1", "consumable", "potion"] },
  { key: "quick_2", label: "Быстрый слот 2", icon: "🧪", aliases: ["quick_2", "quick2", "consumable", "potion"] },
  { key: "quick_3", label: "Быстрый слот 3", icon: "📜", aliases: ["quick_3", "quick3", "scroll", "grenade"] },
];

function ensureCabinetInventoryStateDefaults() {
  CABINET_INVENTORY_STATE.customFormOpen ??= false;
  CABINET_INVENTORY_STATE.filtersVisible ??= false;
  CABINET_INVENTORY_STATE.customDraft ??= {};
  CABINET_INVENTORY_STATE.search ??= "";
  CABINET_INVENTORY_STATE.rarity ??= "";
  CABINET_INVENTORY_STATE.magic ??= "";
  CABINET_INVENTORY_STATE.category ??= "";
  CABINET_INVENTORY_STATE.equippedOnly ??= false;
  CABINET_INVENTORY_STATE.sort ??= "name";
  CABINET_INVENTORY_STATE.viewMode ??= "grid";
  CABINET_INVENTORY_STATE.equipmentVisible ??= false;
  CABINET_INVENTORY_STATE.slotSelections ??= {};
  CABINET_INVENTORY_STATE.equipment ??= loadEquipmentStateLocal();
}

function getCustomItemDraftDefaults() {
  return {
    customItemName: "",
    customItemQuantity: "1",
    customItemCategory: "прочее",
    customItemRarity: "common",
    customItemQuality: "стандартное",
    customItemWeight: "",
    customItemPriceGold: "",
    customItemPriceSilver: "",
    customItemPriceCopper: "",
    customItemDescription: "",
    customItemProperties: "",
    customItemRequirements: "",
    customItemEquipSlot: "",
    customItemMagical: false,
    customItemAttunement: false,
  };
}

function getCustomItemDraft() {
  CABINET_INVENTORY_STATE.customDraft = {
    ...getCustomItemDraftDefaults(),
    ...(CABINET_INVENTORY_STATE.customDraft || {}),
  };
  return CABINET_INVENTORY_STATE.customDraft;
}

function setCustomItemDraftValue(id, value) {
  const draft = getCustomItemDraft();
  draft[id] = value;
}

function clearCustomItemDraft() {
  CABINET_INVENTORY_STATE.customDraft = getCustomItemDraftDefaults();
}

function getEquipmentStorageKey() {
  return getUserScopedKey("cabinetEquipment");
}

function loadEquipmentStateLocal() {
  try {
    const raw = localStorage.getItem(getEquipmentStorageKey());
    const parsed = tryParseJson(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch (_) {}
  return {};
}

function saveEquipmentStateLocal() {
  try {
    localStorage.setItem(
      getEquipmentStorageKey(),
      JSON.stringify(CABINET_INVENTORY_STATE.equipment || {})
    );
  } catch (_) {}
}

function getEquipmentState() {
  ensureCabinetInventoryStateDefaults();
  return CABINET_INVENTORY_STATE.equipment;
}

function getInventoryItemId(item) {
  return Number(item?.item_id ?? item?.id ?? 0);
}

function findInventoryItemById(itemId) {
  return getInventoryState().find(
    (entry) => Number(entry?.item_id ?? entry?.id) === Number(itemId)
  ) || null;
}

function getSlotConfig(slotKey) {
  return EQUIPMENT_SLOT_CONFIG.find((slot) => slot.key === slotKey) || null;
}

function resolveSlotLabel(slotKey) {
  return getSlotConfig(slotKey)?.label || slotKey;
}

function getInventoryCategories(items) {
  return [...new Set((Array.isArray(items) ? items : [])
    .map((item) => String(item?.category || "").trim())
    .filter(Boolean))].sort((a, b) => a.localeCompare(b, "ru"));
}

function inferItemSlotOptions(item) {
  const rawSlot = String(item?.slot || item?.equip_slot || "").trim().toLowerCase();
  if (rawSlot) {
    const matched = EQUIPMENT_SLOT_CONFIG.filter((slot) =>
      slot.aliases.some((alias) => alias === rawSlot)
    );
    if (matched.length) return matched.map((slot) => slot.key);
  }

  const blob = [
    item?.name,
    item?.category,
    item?.type,
    item?.tags,
    item?.properties,
    item?.requirements,
    item?.description,
  ]
    .flat()
    .join(" ")
    .toLowerCase();

  if (!blob) return [];

  if (/ring|кольц/.test(blob)) return ["ring_1", "ring_2"];
  if (/amulet|neck|ожерел|амулет|кулон|подвес/.test(blob)) return ["amulet"];
  if (/belt|waist|пояс|ремен/.test(blob)) return ["belt"];
  if (/cloak|cape|плащ|накид/.test(blob)) return ["cloak"];
  if (/boot|shoe|feet|сапог|ботин|обув/.test(blob)) return ["boots"];
  if (/glove|gauntlet|перчат|наруч/.test(blob)) return ["gloves"];
  if (/helmet|helm|head|hood|шлем|капюш|маск|голов/.test(blob)) return ["head"];
  if (/armor|chest|robe|body|torso|брон|доспех|кирас|одежд|мант|robe/.test(blob)) return ["chest"];
  if (/shield|щит/.test(blob)) return ["off_hand"];
  if (/arrow|bolt|ammo|quiver|стрел|болт|боеприп/.test(blob)) return ["quiver"];
  if (/bow|crossbow|longbow|shortbow|арбалет|лук/.test(blob)) return ["ranged"];
  if (/potion|elixir|poison|grenade|зель|эликс|яд|гранат|бомб/.test(blob)) return ["quick_1", "quick_2"];
  if (/scroll|свит/.test(blob)) return ["quick_3"];
  if (/tool|instrument|artisan|инструмент|набор|отмыч|молот|кист/.test(blob)) return ["instrument"];
  if (/staff|wand|dagger|sword|axe|mace|spear|hammer|weapon|посох|жезл|кинжал|меч|топор|булав|копь|молот|оруж/.test(blob)) {
    return ["main_hand", "off_hand"];
  }
  if (/accessory|jewel|jewelry|аксессуар|украш/.test(blob)) return ["amulet", "ring_1", "ring_2"];

  return [];
}

function getEquippedSlotForItem(itemId) {
  const equipment = getEquipmentState();
  return Object.entries(equipment).find(([, value]) => Number(value?.itemId) === Number(itemId))?.[0] || null;
}

function cleanupEquipmentState() {
  const equipment = getEquipmentState();
  let mutated = false;

  Object.keys(equipment).forEach((slotKey) => {
    const itemId = Number(equipment?.[slotKey]?.itemId);
    const item = findInventoryItemById(itemId);
    if (!item) {
      delete equipment[slotKey];
      mutated = true;
    }
  });

  if (mutated) saveEquipmentStateLocal();
}

function unequipItemFromAllSlots(itemId) {
  const equipment = getEquipmentState();
  let changed = false;

  Object.keys(equipment).forEach((slotKey) => {
    if (Number(equipment?.[slotKey]?.itemId) === Number(itemId)) {
      delete equipment[slotKey];
      changed = true;
    }
  });

  if (changed) saveEquipmentStateLocal();
  return changed;
}

function equipInventoryItem(itemId, slotKey) {
  const item = findInventoryItemById(itemId);
  if (!item) {
    showToast("Предмет не найден для экипировки");
    return false;
  }

  const allowed = inferItemSlotOptions(item);
  if (!allowed.includes(slotKey)) {
    showToast("Этот предмет нельзя надеть в выбранный слот");
    return false;
  }

  const equipment = getEquipmentState();
  unequipItemFromAllSlots(itemId);

  equipment[slotKey] = {
    itemId: Number(itemId),
    equippedAt: new Date().toISOString(),
  };

  saveEquipmentStateLocal();
  emitCabinetHistory({
    scope: "inventory",
    type: "equip_item",
    action: "equip_item",
    title: `Экипирован предмет: ${item?.name || "предмет"}`,
    message: `${item?.name || "Предмет"} надет в слот ${resolveSlotLabel(slotKey)}`,
    item_name: item?.name,
    slot: slotKey,
  });
  showToast(`Надето: ${item?.name || "предмет"} • ${resolveSlotLabel(slotKey)}`);
  return true;
}

function unequipSlot(slotKey) {
  const equipment = getEquipmentState();
  const itemId = Number(equipment?.[slotKey]?.itemId);
  const item = findInventoryItemById(itemId);
  if (!equipment?.[slotKey]) return false;

  delete equipment[slotKey];
  saveEquipmentStateLocal();
  emitCabinetHistory({
    scope: "inventory",
    type: "unequip_item",
    action: "unequip_item",
    title: `Снят предмет: ${item?.name || "предмет"}`,
    message: `${item?.name || "Предмет"} снят из слота ${resolveSlotLabel(slotKey)}`,
    item_name: item?.name,
    slot: slotKey,
  });
  showToast(`Снято: ${item?.name || "предмет"}`);
  return true;
}

function collectItemPassiveTexts(item) {
  const pieces = [];
  const pushValue = (value, label = "") => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach((part) => pushValue(part, label));
      return;
    }
    if (typeof value === "object") {
      Object.values(value).forEach((part) => pushValue(part, label));
      return;
    }
    const text = stripKnownFieldPrefix(String(value).trim(), [
      label,
      "Свойства",
      "Описание",
      "Требования",
      "Properties",
      "Description",
      "Requirements",
    ]);
    if (!text) return;
    pieces.push(label ? `${label}: ${text}` : text);
  };

  pushValue(item?.effect, "Эффект");
  pushValue(item?.abilities, "Способности");
  pushValue(item?.context_effects, "Контекст");
  pushValue(item?.condition_effects, "Условия");
  pushValue(item?.passive_effects, "Пассивно");
  pushValue(item?.properties, "Свойства");
  pushValue(item?.description, "Описание");

  return [...new Set(pieces)].filter(Boolean).slice(0, 4);
}

function renderEquippedEffectsTextSummary(effects, emptySlots) {
  if (!effects.length) {
    return `
      <div class="muted" style="font-size:0.82rem; line-height:1.45;">
        Эффекты появятся после экипировки предметов.
      </div>
    `;
  }

  const totalEffects = effects.reduce(
    (sum, entry) => sum + safeNumber(entry?.lines?.length, 0),
    0
  );
  const attunedCount = effects.filter((entry) => entry?.attunement).length;

  return `
    <div style="display:flex; flex-direction:column; gap:6px;">
      <div class="muted" style="font-size:0.82rem; line-height:1.45;">
        Надето предметов: <strong>${effects.length}</strong> из ${EQUIPMENT_SLOT_CONFIG.length}. Пустых слотов: <strong>${emptySlots}</strong>. Требуют настройки: <strong>${attunedCount}</strong>. Найдено эффектов: <strong>${totalEffects}</strong>.
      </div>

      ${effects
        .map((entry) => {
          const details = (entry?.lines || []).length
            ? entry.lines.join(" • ")
            : "Эффекты не заданы";
          const tail = entry?.attunement ? " Требует настройки." : "";

          return `
            <div class="muted" style="font-size:0.82rem; line-height:1.45;">
              <strong>${escapeHtml(entry.slot)}</strong> — ${escapeHtml(entry.itemName)}. ${escapeHtml(details)}${tail}
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderEquipmentPanel(items) {
  ensureCabinetInventoryStateDefaults();
  cleanupEquipmentState();

  const equipment = getEquipmentState();
  const effects = [];

  const slotsMarkup = EQUIPMENT_SLOT_CONFIG.map((slot) => {
    const equipped = equipment?.[slot.key];
    const item = equipped ? findInventoryItemById(equipped.itemId) : null;
    const itemId = getInventoryItemId(item);
    const rareClass = item ? rarityClass(item?.rarity) : "";
    const passiveLines = item ? collectItemPassiveTexts(item) : [];

    if (item) {
      effects.push({
        slot: slot.label,
        itemName: item?.name || "Предмет",
        lines: passiveLines,
        attunement: Boolean(item?.attunement),
      });
    }

    return `
      <div class="inventory-ref-slot ${item ? "inventory-ref-slot-filled" : ""}" data-slot-key="${escapeHtml(slot.key)}">
        <div class="inventory-ref-slot-icon">${escapeHtml(slot.icon || "◇")}</div>
        <div class="inventory-ref-slot-copy">
          <div class="inventory-ref-slot-label">${escapeHtml(slot.label)}</div>
          ${item
            ? `<div class="inventory-ref-slot-item ${escapeHtml(rareClass)}">${escapeHtml(item?.name || "Предмет")}</div>`
            : `<div class="inventory-ref-slot-empty">Пусто</div>`}
        </div>
        ${item ? `<button class="inventory-ref-slot-clear" type="button" title="Снять" aria-label="Снять ${escapeHtml(item.name || "предмет")} — ${escapeHtml(slot.label)}" data-cabinet-unequip-slot="${escapeHtml(slot.key)}">×</button>` : ""}
      </div>
    `;
  }).join("");

  const equipped = getEquippedEntries();
  const emptySlots = Math.max(0, EQUIPMENT_SLOT_CONFIG.length - equipped.length);
  const totalSlots = EQUIPMENT_SLOT_CONFIG.length;
  const filledPercent = totalSlots ? Math.round((equipped.length / totalSlots) * 100) : 0;

  return `
    <aside class="inventory-ref-rail">
      <section class="inventory-ref-panel inventory-ref-equipment-panel">
        <div class="inventory-ref-panel-head">
          <div>
            <div class="inventory-ref-kicker">Снаряжение</div>
            <h3>Слоты персонажа</h3>
          </div>
          <span class="inventory-ref-count-pill">${escapeHtml(String(equipped.length))}/${escapeHtml(String(totalSlots))}</span>
        </div>

        <div class="inventory-ref-equipment-meter">
          <span style="width:${escapeHtml(String(filledPercent))}%"></span>
        </div>

        <div class="inventory-ref-slot-grid ${CABINET_INVENTORY_STATE.equipmentVisible ? "" : "inventory-ref-slot-grid-compact"}">
          ${slotsMarkup}
        </div>

        <button class="btn inventory-ref-wide-btn" type="button" id="cabinetToggleEquipmentBtn">
          ${CABINET_INVENTORY_STATE.equipmentVisible ? "Свернуть слоты" : "Показать все слоты"}
        </button>
      </section>

      <section class="inventory-ref-panel inventory-ref-effects-panel">
        <div class="inventory-ref-panel-head inventory-ref-panel-head-compact">
          <div>
            <div class="inventory-ref-kicker">Эффекты</div>
            <h3>Что даёт надетое</h3>
          </div>
        </div>
        ${renderEquippedEffectsTextSummary(effects, emptySlots)}
      </section>
    </aside>
  `;
}

function getCabinetFilteredInventory(items) {
  ensureCabinetInventoryStateDefaults();

  const search = String(CABINET_INVENTORY_STATE.search || "").trim().toLowerCase();
  const rarity = String(CABINET_INVENTORY_STATE.rarity || "").trim().toLowerCase();
  const magic = String(CABINET_INVENTORY_STATE.magic || "").trim().toLowerCase();
  const category = String(CABINET_INVENTORY_STATE.category || "").trim().toLowerCase();
  const equippedOnly = Boolean(CABINET_INVENTORY_STATE.equippedOnly);
  const sort = String(CABINET_INVENTORY_STATE.sort || "name");

  let result = Array.isArray(items) ? [...items] : [];

  if (search) {
    result = result.filter((item) => {
      const haystack = [
        item?.name,
        item?.category,
        item?.rarity,
        item?.description,
        item?.properties,
        item?.requirements,
      ].join(" ").toLowerCase();
      return haystack.includes(search);
    });
  }

  if (rarity) {
    result = result.filter((item) => normalizeRarityValue(item?.rarity) === rarity);
  }

  if (magic === "magic") {
    result = result.filter((item) => Boolean(item?.is_magical));
  }
  if (magic === "mundane") {
    result = result.filter((item) => !item?.is_magical);
  }

  if (category) {
    result = result.filter((item) => String(item?.category || "").trim().toLowerCase() === category);
  }

  if (equippedOnly) {
    result = result.filter((item) => Boolean(getEquippedSlotForItem(getInventoryItemId(item))));
  }

  if (sort === "price_asc") {
    result.sort((a, b) => moneyPartsToCp(a?.price_gold, a?.price_silver, a?.price_copper) - moneyPartsToCp(b?.price_gold, b?.price_silver, b?.price_copper));
  } else if (sort === "price_desc") {
    result.sort((a, b) => moneyPartsToCp(b?.price_gold, b?.price_silver, b?.price_copper) - moneyPartsToCp(a?.price_gold, a?.price_silver, a?.price_copper));
  } else if (sort === "rarity") {
    const order = { common: 1, uncommon: 2, rare: 3, 'very rare': 4, legendary: 5, artifact: 6 };
    result.sort((a, b) => (order[normalizeRarityValue(a?.rarity)] || 0) - (order[normalizeRarityValue(b?.rarity)] || 0));
  } else {
    result.sort((a, b) => String(a?.name || "").localeCompare(String(b?.name || ""), "ru"));
  }

  return result;
}


function inventoryCategoryIcon(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (/weapon|оруж/.test(raw)) return "🗡";
  if (/armor|брон|досп/.test(raw)) return "🛡";
  if (/accessory|amulet|ring|украш|кольц|амул/.test(raw)) return "💍";
  if (/cloth|одеж|robe|cloak|плащ/.test(raw)) return "👕";
  if (/arrow|bolt|grenade|стрел|гранат|ammo/.test(raw)) return "➶";
  if (/tool|инструмент/.test(raw)) return "🛠";
  if (/potion|elixir|poison|зель|яд|эликс/.test(raw)) return "🧪";
  if (/alchemy|ingredient|ингреди|экстракт|алх/.test(raw)) return "⚗";
  if (/book|note|книг|записк/.test(raw)) return "📘";
  if (/scroll|свит/.test(raw)) return "📜";
  if (/food|drink|припас|еда|напит/.test(raw)) return "🍖";
  return "◇";
}

function getInventoryWeightValue(item) {
  const qty = Math.max(1, safeNumber(item?.quantity, 1));
  const raw = item?.weight ?? item?.weight_lb ?? item?.weight_lbs ?? item?.properties?.weight;
  const weight = safeNumber(raw, 0);
  return Math.max(0, weight * qty);
}

function formatInventoryWeight(value) {
  const weight = safeNumber(value, 0);
  if (!weight) return "0";
  return Number.isInteger(weight) ? String(weight) : weight.toFixed(1).replace(/\.0$/, "");
}

function getInventoryTotalWeight(items) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => sum + getInventoryWeightValue(item), 0);
}

function getInventoryTotalValueCp(items) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => {
    const qty = Math.max(1, safeNumber(item?.quantity, 1));
    const cp = moneyPartsToCp(
      item?.price_gold ?? item?.base_price_gold ?? item?.sell_price_gold,
      item?.price_silver ?? item?.base_price_silver ?? item?.sell_price_silver,
      item?.price_copper ?? item?.base_price_copper ?? item?.sell_price_copper
    );
    return sum + cp * qty;
  }, 0);
}

function formatCpCompact(cp) {
  const parts = cpToMoneyParts(cp);
  const result = [];
  if (parts.gold) result.push(`${parts.gold}з`);
  if (parts.silver) result.push(`${parts.silver}с`);
  if (parts.copper) result.push(`${parts.copper}м`);
  return result.length ? result.join(" ") : "—";
}

function getInventoryItemArtUrl(item) {
  const raw = String(item?.image_url || item?.image || item?.icon || item?.thumbnail || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("/")) return raw;
  if (raw.startsWith("static/")) return `/${raw}`;
  return `/static/images/${raw}`;
}

function getInventoryCategoryCounts(items) {
  const counts = new Map();
  (Array.isArray(items) ? items : []).forEach((item) => {
    const category = String(item?.category || "misc").trim() || "misc";
    counts.set(category, (counts.get(category) || 0) + Math.max(1, safeNumber(item?.quantity, 1)));
  });
  return counts;
}

function renderInventoryCategoryTabs(items) {
  const counts = getInventoryCategoryCounts(items);
  const categories = [...counts.keys()].sort((a, b) => inventoryCategoryLabel(a).localeCompare(inventoryCategoryLabel(b), "ru"));
  const active = String(CABINET_INVENTORY_STATE.category || "").trim().toLowerCase();
  const total = getInventoryCount(items);

  return `
    <div class="inventory-ref-category-tabs" role="group" aria-label="Категории инвентаря">
      <button class="inventory-ref-category-tab ${!active ? "active" : ""}" type="button" aria-pressed="${!active}" data-cabinet-inventory-category-tab="">
        <span>✦</span><strong>Все</strong><em>${escapeHtml(String(total))}</em>
      </button>
      ${categories.map((category) => {
        const normalized = String(category || "").trim().toLowerCase();
        const isActive = active === normalized;
        return `
          <button class="inventory-ref-category-tab ${isActive ? "active" : ""}" type="button" aria-pressed="${isActive}" data-cabinet-inventory-category-tab="${escapeHtml(normalized)}">
            <span>${escapeHtml(inventoryCategoryIcon(category))}</span>
            <strong>${escapeHtml(inventoryCategoryLabel(category))}</strong>
            <em>${escapeHtml(String(counts.get(category) || 0))}</em>
          </button>
        `;
      }).join("")}
    </div>
  `;
}

function renderInventoryMetric(label, value, note = "") {
  return `
    <div class="inventory-ref-metric">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value)}</strong>
      ${note ? `<small>${escapeHtml(note)}</small>` : ""}
    </div>
  `;
}

function renderInventorySummary(items) {
  const totalCount = getInventoryCount(items);
  const totalWeight = getInventoryTotalWeight(items);
  const totalValue = getInventoryTotalValueCp(items);
  const user = getCurrentUser() || window.__appUser || {};
  const moneyLabel = user?.money_label || window.__appMoneyLabel || window.__playerMoneyLabel || "—";
  return `
    <section class="cabinet-block cab-panel inventory-ref-hero inventory-ref-hero-compact">
      <div class="inventory-ref-hero-main">
        <h2 class="cab-title">Инвентарь</h2>
      </div>

      <div class="inventory-ref-resource-bar">
        ${renderInventoryMetric("Золото", moneyLabel)}
        ${renderInventoryMetric("Вес", formatInventoryWeight(totalWeight), "lb")}
        ${renderInventoryMetric("Предметов", String(totalCount), "в сумке")}
        ${renderInventoryMetric("Стоимость", formatCpCompact(totalValue), "оценка")}
      </div>
    </section>
  `;
}

function renderInventoryToolbar() {
  ensureCabinetInventoryStateDefaults();
  const inventory = getInventoryState();
  const { rarity, magic, category, equippedOnly, filtersVisible } = CABINET_INVENTORY_STATE;
  const count = [rarity, magic, category, equippedOnly].filter(Boolean).length;

  return `
    <section class="cabinet-block cab-panel inventory-ref-toolbar inventory-ref-toolbar-compact">
      <div class="inventory-ref-toolbar-top">
        <div class="inventory-ref-toolbar-actions cab-actions">
          <button class="btn" type="button" id="cabinetRefreshInventoryBtn">Обновить</button>
          ${inventory.length ? `<button class="btn" type="button" id="cabinetToggleInventoryFiltersBtn" aria-expanded="${CABINET_INVENTORY_STATE.filtersVisible}">${filtersVisible ? "Свернуть" : "Фильтры" + (count ? " · " + count : "")}</button>` : ""}
          <button class="btn btn-primary" type="button" id="cabinetAddCustomItemBtn" aria-expanded="${CABINET_INVENTORY_STATE.customFormOpen}">
            ${CABINET_INVENTORY_STATE.customFormOpen ? "Скрыть форму" : "Добавить"}
          </button>
        </div>
      </div>

      ${inventory.length ? `
      <div class="inventory-ref-quickbar cab-fields">
        <div class="filter-group inventory-ref-search-field">
          <label for="cabinetInventorySearch">Поиск</label>
          <input id="cabinetInventorySearch" type="text" value="${escapeHtml(CABINET_INVENTORY_STATE.search)}" placeholder="Название, эффект, описание, свойство..." />
        </div>

        <div class="filter-group inventory-ref-sort-field">
          <label for="cabinetInventorySort">Сортировка</label>
          <select id="cabinetInventorySort">
            <option value="name" ${CABINET_INVENTORY_STATE.sort === "name" ? "selected" : ""}>Название</option>
            <option value="price_asc" ${CABINET_INVENTORY_STATE.sort === "price_asc" ? "selected" : ""}>Дешёвые</option>
            <option value="price_desc" ${CABINET_INVENTORY_STATE.sort === "price_desc" ? "selected" : ""}>Дорогие</option>
            <option value="rarity" ${CABINET_INVENTORY_STATE.sort === "rarity" ? "selected" : ""}>Редкость</option>
          </select>
        </div>

        <div class="filter-group inventory-ref-view-field">
          <label for="cabinetInventoryViewMode">Вид</label>
          <select id="cabinetInventoryViewMode">
            <option value="grid" ${CABINET_INVENTORY_STATE.viewMode === "grid" ? "selected" : ""}>Карточки</option>
            <option value="inventory" ${CABINET_INVENTORY_STATE.viewMode === "inventory" ? "selected" : ""}>Список</option>
            <option value="table" ${CABINET_INVENTORY_STATE.viewMode === "table" ? "selected" : ""}>Таблица</option>
          </select>
        </div>
      </div>


      ${CABINET_INVENTORY_STATE.filtersVisible ? `
        <div class="inventory-ref-filter-grid inventory-ref-advanced-filters">
          <div class="filter-group">
            <label for="cabinetInventoryRarity">Редкость</label>
            <select id="cabinetInventoryRarity">
              <option value="">Любая</option>
              <option value="common" ${CABINET_INVENTORY_STATE.rarity === "common" ? "selected" : ""}>Обычный</option>
              <option value="uncommon" ${CABINET_INVENTORY_STATE.rarity === "uncommon" ? "selected" : ""}>Необычный</option>
              <option value="rare" ${CABINET_INVENTORY_STATE.rarity === "rare" ? "selected" : ""}>Редкий</option>
              <option value="very rare" ${CABINET_INVENTORY_STATE.rarity === "very rare" ? "selected" : ""}>Очень редкий</option>
              <option value="legendary" ${CABINET_INVENTORY_STATE.rarity === "legendary" ? "selected" : ""}>Легендарный</option>
              <option value="artifact" ${CABINET_INVENTORY_STATE.rarity === "artifact" ? "selected" : ""}>Артефакт</option>
            </select>
          </div>

          <div class="filter-group">
            <label for="cabinetInventoryMagic">Магия</label>
            <select id="cabinetInventoryMagic">
              <option value="" ${CABINET_INVENTORY_STATE.magic === "" ? "selected" : ""}>Любая</option>
              <option value="magic" ${CABINET_INVENTORY_STATE.magic === "magic" ? "selected" : ""}>Магические</option>
              <option value="mundane" ${CABINET_INVENTORY_STATE.magic === "mundane" ? "selected" : ""}>Немагические</option>
            </select>
          </div>

          <div class="filter-group">
            <label for="cabinetInventoryCategory">Категория</label>
            <select id="cabinetInventoryCategory">
              <option value="">Все категории</option>
              ${getInventoryCategories(inventory)
                .map((category) => {
                  const normalized = String(category || "").trim().toLowerCase();
                  return `<option value="${escapeHtml(normalized)}" ${String(CABINET_INVENTORY_STATE.category || "") === normalized ? "selected" : ""}>${escapeHtml(inventoryCategoryLabel(category))}</option>`;
                })
                .join("")}
            </select>
          </div>

          <label class="inline-checkbox compact-inline-checkbox inventory-ref-equipped-toggle">
            <input id="cabinetInventoryEquippedOnly" type="checkbox" ${CABINET_INVENTORY_STATE.equippedOnly ? "checked" : ""} />
            Только надетое
          </label>
        </div>
      ` : ""}
      ` : ""}
    </section>
  `;
}

function renderCustomItemForm() {
  if (!CABINET_INVENTORY_STATE.customFormOpen) return "";
  const draft = getCustomItemDraft();

  return `
    <div class="cabinet-block custom-item-form" id="cabinetCustomItemFormBlock">
      <div class="custom-item-form-head">
        <h3>Новый предмет</h3>
        <span class="muted">Сохранится в этом браузере</span>
      </div>
      <div class="custom-item-form-sections">
        <section class="custom-item-section custom-item-section-main">
          <h4>Основа</h4>
          <div class="custom-item-field-grid custom-item-field-grid-main cab-fields">
            <div class="filter-group custom-item-field-wide">
              <label for="customItemName">Название *</label>
              <input id="customItemName" type="text" value="${escapeHtml(draft.customItemName)}" placeholder="Флакон чёрной крови" />
            </div>

            <div class="filter-group custom-item-field-qty">
              <label for="customItemQuantity">Кол-во</label>
              <input id="customItemQuantity" type="number" min="1" step="1" inputmode="numeric" value="${escapeHtml(draft.customItemQuantity)}" />
            </div>

            <div class="filter-group">
              <label for="customItemCategory">Категория</label>
              <input id="customItemCategory" type="text" value="${escapeHtml(draft.customItemCategory)}" />
            </div>

            <div class="filter-group">
              <label for="customItemRarity">Редкость</label>
              <select id="customItemRarity">
                ${["common", "uncommon", "rare", "very rare", "legendary", "artifact"].map((rarity) => `
                  <option value="${escapeHtml(rarity)}" ${draft.customItemRarity === rarity ? "selected" : ""}>${escapeHtml(rarityLabel(rarity))}</option>
                `).join("")}
              </select>
            </div>

            <div class="filter-group">
              <label for="customItemQuality">Качество</label>
              <select id="customItemQuality">
                ${["стандартное", "хорошее", "идеальное"].map((quality) => `
                  <option value="${escapeHtml(quality)}" ${draft.customItemQuality === quality ? "selected" : ""}>${escapeHtml(quality)}</option>
                `).join("")}
              </select>
            </div>

            <div class="filter-group">
              <label for="customItemEquipSlot">Слот</label>
              <select id="customItemEquipSlot">
                <option value="">Без слота</option>
                ${EQUIPMENT_SLOT_CONFIG.map((slot) => `<option value="${escapeHtml(slot.key)}" ${draft.customItemEquipSlot === slot.key ? "selected" : ""}>${escapeHtml(slot.label)}</option>`).join("")}
              </select>
            </div>
          </div>
        </section>

        <section class="custom-item-section">
          <h4>Цена и вес</h4>
          <div class="custom-item-field-grid custom-item-field-grid-economy">
            <div class="filter-group">
              <label for="customItemPriceGold">Золото</label>
              <input id="customItemPriceGold" type="number" min="0" step="1" inputmode="numeric" value="${escapeHtml(draft.customItemPriceGold)}" placeholder="пусто" />
            </div>

            <div class="filter-group">
              <label for="customItemPriceSilver">Серебро</label>
              <input id="customItemPriceSilver" type="number" min="0" step="1" inputmode="numeric" value="${escapeHtml(draft.customItemPriceSilver)}" placeholder="пусто" />
            </div>

            <div class="filter-group">
              <label for="customItemPriceCopper">Медь</label>
              <input id="customItemPriceCopper" type="number" min="0" step="1" inputmode="numeric" value="${escapeHtml(draft.customItemPriceCopper)}" placeholder="пусто" />
            </div>

            <div class="filter-group">
              <label for="customItemWeight">Вес</label>
              <input id="customItemWeight" type="number" min="0" step="0.1" inputmode="decimal" value="${escapeHtml(draft.customItemWeight)}" placeholder="пусто" />
            </div>

            <label class="inline-checkbox compact-inline-checkbox custom-item-check">
              <input id="customItemMagical" type="checkbox" ${draft.customItemMagical ? "checked" : ""} />
              <span>Магический</span>
            </label>

            <label class="inline-checkbox compact-inline-checkbox custom-item-check">
              <input id="customItemAttunement" type="checkbox" ${draft.customItemAttunement ? "checked" : ""} />
              <span>Настройка</span>
            </label>
          </div>
        </section>

        <section class="custom-item-section custom-item-section-text">
          <h4>Описание и свойства</h4>
          <div class="custom-item-text-grid">
            <div class="filter-group">
              <label for="customItemDescription">Описание</label>
              <textarea id="customItemDescription" rows="4" placeholder="Краткое описание предмета">${escapeHtml(draft.customItemDescription)}</textarea>
            </div>

            <div class="filter-group">
              <label for="customItemProperties">Свойства и эффекты</label>
              <textarea id="customItemProperties" rows="4" placeholder="+1 к инициативе • иммунитет к яду • бонус к скрытности">${escapeHtml(draft.customItemProperties)}</textarea>
            </div>

            <div class="filter-group">
              <label for="customItemRequirements">Требования</label>
              <textarea id="customItemRequirements" rows="4" placeholder="Только волшебник, уровень 5+">${escapeHtml(draft.customItemRequirements)}</textarea>
            </div>
          </div>
        </section>
      </div>

      <div class="modal-actions custom-item-form-actions cab-actions">
        <button class="btn btn-success" type="button" id="cabinetSaveCustomItemBtn">Добавить предмет</button>
        <button class="btn" type="button" id="cabinetResetCustomItemBtn">Сбросить</button>
      </div>

    </div>
  `;
}

function buildCustomItemFromForm() {
  const inventory = getInventoryState();
  const nextId = getNextCustomItemId(inventory);

  const name = safeText(getEl("customItemName")?.value, "").trim();
  const quantity = readCustomItemNumber("customItemQuantity", {
    fallback: 1,
    min: 1,
    integer: true,
    label: "Количество",
  });
  const category = safeText(getEl("customItemCategory")?.value, "прочее").trim() || "прочее";
  const rarity = normalizeRarityValue(getEl("customItemRarity")?.value || "common");
  const quality = normalizeQuality(getEl("customItemQuality")?.value || "стандартное");
  const weight = readCustomItemNumber("customItemWeight", {
    fallback: 0,
    min: 0,
    integer: false,
    disallowZero: true,
    label: "Вес",
  });
  const slot = safeText(getEl("customItemEquipSlot")?.value, "").trim();

  const priceGold = readCustomItemNumber("customItemPriceGold", {
    fallback: 0,
    min: 0,
    integer: true,
    disallowZero: true,
    label: "Цена в золоте",
  });
  const priceSilver = readCustomItemNumber("customItemPriceSilver", {
    fallback: 0,
    min: 0,
    integer: true,
    disallowZero: true,
    label: "Цена в серебре",
  });
  const priceCopper = readCustomItemNumber("customItemPriceCopper", {
    fallback: 0,
    min: 0,
    integer: true,
    disallowZero: true,
    label: "Цена в меди",
  });

  const description = stripKnownFieldPrefix(getEl("customItemDescription")?.value, ["Описание", "Description"]);
  const properties = stripKnownFieldPrefix(getEl("customItemProperties")?.value, ["Свойства", "Пассивки", "Механика", "Properties"]);
  const requirements = stripKnownFieldPrefix(getEl("customItemRequirements")?.value, ["Требования", "Requirements"]);

  const isMagical = Boolean(getEl("customItemMagical")?.checked);
  const attunement = Boolean(getEl("customItemAttunement")?.checked);

  if (!name) throw new Error("Укажи название кастомного предмета");

  const baseCp = moneyPartsToCp(priceGold, priceSilver, priceCopper);
  const sellCp = baseCp > 0 ? Math.max(1, Math.floor(baseCp * 0.5)) : 0;
  const sellParts = cpToMoneyParts(sellCp);

  return {
    id: nextId,
    item_id: nextId,
    trader_id: null,
    local_id: `custom_${nextId}`,
    source: "cabinet_custom",
    is_custom: true,
    name,
    quantity,
    category,
    rarity,
    quality,
    weight,
    slot: slot || undefined,
    is_magical: isMagical,
    attunement,
    description,
    properties,
    requirements,
    price_gold: priceGold,
    price_silver: priceSilver,
    price_copper: priceCopper,
    base_price_gold: priceGold,
    base_price_silver: priceSilver,
    base_price_copper: priceCopper,
    sell_price_gold: sellParts.gold,
    sell_price_silver: sellParts.silver,
    sell_price_copper: sellParts.copper,
    stock: quantity,
  };
}

function resetCustomItemFormValues() {
  const defaults = getCustomItemDraftDefaults();
  clearCustomItemDraft();

  Object.entries(defaults).forEach(([id, value]) => {
    const el = getEl(id);
    if (!el) return;
    if (el.type === "checkbox") {
      el.checked = Boolean(value);
    } else {
      el.value = value;
    }
  });
}

async function addCustomInventoryItem() {
  const customItem = buildCustomItemFromForm();
  const inventory = getInventoryState();

  const sameIndex = inventory.findIndex((entry) => {
    if (!entry?.is_custom) return false;
    return (
      String(entry.name || "").trim().toLowerCase() === customItem.name.toLowerCase() &&
      String(entry.category || "").trim().toLowerCase() === customItem.category.toLowerCase() &&
      String(entry.rarity || "").trim().toLowerCase() === customItem.rarity.toLowerCase() &&
      String(entry.description || "").trim() === customItem.description
    );
  });

  if (sameIndex >= 0) {
    inventory[sameIndex].quantity = Math.max(1, safeNumber(inventory[sameIndex].quantity, 1)) + customItem.quantity;
  } else {
    inventory.push(customItem);
  }

  syncInventoryToUi(inventory);
  await tryPersistInventoryToServer();
  clearCustomItemDraft();
  renderCabinetInventory();

  emitCabinetHistory({
    scope: "inventory",
    type: "custom_item_add",
    action: "custom_item_add",
    title: `Добавлен кастомный предмет: ${customItem.name}`,
    message: [
      `Кол-во: ${customItem.quantity}`,
      `Категория: ${customItem.category}`,
      `Редкость: ${customItem.rarity}`,
      `Цена: ${formatPriceLabel(customItem)}`,
    ].join(" • "),
    item_name: customItem.name,
    category: customItem.category,
    quantity: customItem.quantity,
    price_label: formatPriceLabel(customItem),
  });

  showToast(`Добавлен кастомный предмет: ${customItem.name}`);
}

async function changeInventoryQuantity(itemId, delta) {
  const inventory = getInventoryState();
  const index = inventory.findIndex((entry) => Number(entry?.item_id ?? entry?.id) === Number(itemId));
  if (index < 0) {
    showToast("Предмет не найден");
    return;
  }

  inventory[index].quantity = Math.max(1, safeNumber(inventory[index].quantity, 1) + safeNumber(delta, 0));
  syncInventoryToUi();
  await tryPersistInventoryToServer();
  renderCabinetInventory();

  emitCabinetHistory({
    scope: "inventory",
    type: "inventory_quantity_update",
    action: "inventory_quantity_update",
    title: `Изменено количество: ${inventory[index].name || "предмет"}`,
    message: `Новое количество: ${inventory[index].quantity}`,
    item_name: inventory[index].name,
    quantity: inventory[index].quantity,
  });
}

async function removeInventoryEntryFromCabinet(itemId) {
  const inventory = getInventoryState();
  const index = inventory.findIndex((entry) => Number(entry?.item_id ?? entry?.id) === Number(itemId));
  if (index < 0) {
    showToast("Предмет не найден");
    return;
  }

  const [removed] = inventory.splice(index, 1);
  unequipItemFromAllSlots(itemId);

  syncInventoryToUi();
  await tryPersistInventoryToServer();
  renderCabinetInventory();

  emitCabinetHistory({
    scope: "inventory",
    type: "inventory_remove",
    action: "inventory_remove",
    title: `Удалён предмет: ${removed?.name || "предмет"}`,
    message: `Из инвентаря удалён ${removed?.name || "предмет"}`,
    item_name: removed?.name,
    quantity: removed?.quantity,
  });

  showToast(`Удалено из инвентаря: ${removed?.name || "предмет"}`);
}

function openCabinetItemDescription(item) {
  if (!item) {
    showToast("Описание предмета не найдено");
    return;
  }

  const dialog = document.createElement("dialog");
  dialog.className = "inventory-detail";
  dialog.setAttribute("aria-labelledby", "inventory-detail-title");
  const rareClass = rarityClass(item?.rarity);
  const propertyText = stripKnownFieldPrefix(item?.properties, ["Свойства", "Properties"]);
  const descriptionText = stripKnownFieldPrefix(item?.description, ["Описание", "Description"]);
  const requirementsText = stripKnownFieldPrefix(item?.requirements, ["Требования", "Requirements"]);
  const effects = collectItemPassiveTexts(item).filter((line) => {
    const text = stripKnownFieldPrefix(line, ["Свойства", "Описание", "Требования", "Properties", "Description", "Requirements"]);
    return text && ![propertyText, descriptionText, requirementsText].includes(text);
  });
  const slotOptions = inferItemSlotOptions(item).map(resolveSlotLabel).join(", ");

  dialog.innerHTML = `
    <header>
      <button type="button" aria-label="Закрыть описание" autofocus>×</button>
      <h2 class="${escapeHtml(rareClass)}" id="inventory-detail-title">${escapeHtml(item?.name || "Без названия")}</h2>

      </header><div class="inventory-detail-body"><div class="inventory-detail-facts">
        <span class="${escapeHtml(rareClass)}">Редкость: ${escapeHtml(rarityLabel(item?.rarity))}</span>
        <span>Категория: ${escapeHtml(inventoryCategoryLabel(item?.category))}</span>
        <span>Цена: ${escapeHtml(formatPriceLabel(item))}</span>
        <span>Количество: ${escapeHtml(safeText(item?.quantity, "1"))}</span>
        <span>Слоты: ${escapeHtml(slotOptions || "—")}</span>
        ${item?.attunement ? `<span>Требует настройки</span>` : ""}
        ${item?.is_magical ? `<span>Магический</span>` : ""}
        ${item?.is_custom ? `<span>Свой предмет</span>` : ""}
      </div>

      ${descriptionText ? `<div><h4>Описание</h4><p>${escapeHtml(descriptionText)}</p></div>` : ""}
      ${propertyText ? `<div><h4>Свойства</h4><p>${escapeHtml(propertyText)}</p></div>` : ""}
      ${requirementsText ? `<div><h4>Требования</h4><p>${escapeHtml(requirementsText)}</p></div>` : ""}
      ${effects.length ? `<div><h4>Эффекты</h4><p>${escapeHtml(effects.join(" • "))}</p></div>` : ""}
    </div>
  `;

  dialog.querySelector("button").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  getEl("cabinetModal").append(dialog);
  dialog.showModal();
}

function renderCabinetInventoryItemActions(item) {
  const itemId = getInventoryItemId(item);
  const equippedSlot = getEquippedSlotForItem(itemId);
  const allowedSlots = inferItemSlotOptions(item);
  const selectedSlot = CABINET_INVENTORY_STATE.slotSelections[itemId] || equippedSlot || allowedSlots[0] || "";

  const slotControl = allowedSlots.length > 1
    ? `
      <label class="inventory-ref-slot-select">
        <span>Слот</span>
        <select data-cabinet-slot-select="${escapeHtml(itemId)}">
          ${allowedSlots
            .map((slotKey) => `<option value="${escapeHtml(slotKey)}" ${selectedSlot === slotKey ? "selected" : ""}>${escapeHtml(resolveSlotLabel(slotKey))}</option>`)
            .join("")}
        </select>
      </label>
    `
    : allowedSlots.length === 1
      ? `<div class="inventory-ref-slot-hint">Слот: ${escapeHtml(resolveSlotLabel(allowedSlots[0]))}</div>`
      : `<div class="inventory-ref-slot-hint">Не экипируется</div>`;

  return `
    <div class="inventory-ref-item-actions cab-actions">
      <div class="inventory-ref-action-row">
        <button class="btn" type="button" data-cabinet-open-desc="${escapeHtml(itemId)}">Описание</button>
        <button class="btn" type="button" data-cabinet-item-minus="${escapeHtml(itemId)}">−1</button>
        <button class="btn" type="button" data-cabinet-item-plus="${escapeHtml(itemId)}">＋1</button>
        <button class="btn btn-success" type="button" data-cabinet-sell-item="${escapeHtml(itemId)}">Продать</button>
        <button class="btn btn-danger" type="button" data-cabinet-item-remove="${escapeHtml(itemId)}">Удалить</button>
      </div>

      <div class="inventory-ref-equip-row">
        ${slotControl}
        ${allowedSlots.length ? `<button class="btn btn-primary" type="button" data-cabinet-equip-item="${escapeHtml(itemId)}">${equippedSlot ? "Переодеть" : "Надеть"}</button>` : ""}
        ${equippedSlot ? `<button class="btn" type="button" data-cabinet-unequip-item="${escapeHtml(itemId)}">Снять</button>` : ""}
      </div>
    </div>
  `;
}

function renderCabinetInventoryCard(item) {
  const rareClass = rarityClass(item?.rarity);
  const quantity = safeText(item?.quantity, "1");
  const rarity = rarityLabel(item?.rarity);
  const category = inventoryCategoryLabel(item?.category);
  const categoryIcon = inventoryCategoryIcon(item?.category);
  const price = formatPriceLabel(item);
  const itemId = getInventoryItemId(item);
  const equippedSlot = getEquippedSlotForItem(itemId);
  const passiveShort = collectItemPassiveTexts(item).filter(text => !text.startsWith("Описание:")).slice(0, 2).join(" • ");
  const shortDescription = clampText(item?.description, 118);
  const imageUrl = getInventoryItemArtUrl(item);
  const weight = getInventoryWeightValue(item);

  return `
    <article class="inventory-ref-card ${escapeHtml(rareClass)} ${equippedSlot ? "inventory-ref-card-equipped" : ""}" data-item-id-row="${escapeHtml(itemId)}">
      <div class="inventory-ref-card-art ${imageUrl ? "inventory-ref-card-art-image" : ""}">
        ${imageUrl
          ? `<img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(item?.name || "Предмет")}" loading="lazy">`
          : `<span>${escapeHtml(categoryIcon)}</span>`}
      </div>

      <div class="inventory-ref-card-body">
        <div class="inventory-ref-card-topline">
          <span class="inventory-ref-rarity-label ${escapeHtml(rareClass)}">${escapeHtml(rarity)}</span>
          ${equippedSlot ? `<span class="inventory-ref-equipped-badge">Надето</span>` : ""}
        </div>

        <h3 class="inventory-ref-card-title ${escapeHtml(rareClass)}">${escapeHtml(safeText(item?.name, "Без названия"))}</h3>
        <div class="inventory-ref-card-type">${escapeHtml(category)}</div>

        <div class="inventory-ref-card-stats">
          <span>Кол-во: ${escapeHtml(quantity)}</span>
          <span>Цена: ${escapeHtml(price)}</span>
          <span>Вес: ${escapeHtml(formatInventoryWeight(weight))}</span>
          ${equippedSlot ? `<span>${escapeHtml(resolveSlotLabel(equippedSlot))}</span>` : ""}
        </div>

        ${passiveShort ? `<p class="inventory-ref-card-effect">${escapeHtml(clampText(passiveShort, 120))}</p>` : ""}
        ${shortDescription ? `<p class="inventory-ref-card-desc">${escapeHtml(shortDescription)}</p>` : ""}

        <div class="inventory-ref-card-tags">
          ${item?.is_magical ? `<span>Магия</span>` : ""}
          ${item?.attunement ? `<span>Настройка</span>` : ""}
          ${item?.is_custom ? `<span>Свой предмет</span>` : ""}
        </div>

        ${renderCabinetInventoryItemActions(item)}
      </div>
    </article>
  `;
}

function renderCabinetInventoryGrid(items) {
  const selected = items.find(item => getInventoryItemId(item) === CABINET_INVENTORY_STATE.selectedItemId);
  return `<div class="bag-layout">
    <div class="bag-tiles">
      ${items.map(item => {
        const id = getInventoryItemId(item);
        const image = getInventoryItemArtUrl(item);
        const name = safeText(item?.name, "Без названия");
        return `<button type="button" class="bag-item ${rarityClass(item.rarity)}" data-bag-item="${escapeHtml(String(id))}"
            aria-expanded="${item === selected}" title="${escapeHtml(name)}">
          <span class="bag-art" aria-hidden="true">${image
            ? `<img loading="lazy" src="${escapeHtml(image)}" alt="">`
            : escapeHtml(inventoryCategoryIcon(item.category))}</span>
          ${Number(item.quantity) > 1 ? `<span class="bag-count">×${escapeHtml(String(item.quantity))}</span>` : ""}
          <strong>${escapeHtml(name)}</strong>
          <small class="bag-rarity">${escapeHtml(rarityLabel(item.rarity))}</small>
          ${getEquippedSlotForItem(id) ? "<small>Надето</small>" : ""}
        </button>`;
      }).join("")}
    </div>
    ${selected ? `<aside class="bag-details" aria-label="Выбранный предмет">
      <button class="btn bag-close" type="button" aria-label="Закрыть карточку" title="Закрыть карточку">×</button>
      ${renderCabinetInventoryCard(selected)}
    </aside>` : ""}
  </div>`;
}

function renderCabinetInventoryTable(items) {
  const columns = ["Предмет", "Категория", "Редкость", "Кол-во", "Цена", "Слот", "Действия"];
  return `
    <div class="inventory-ref-table-wrap" tabindex="0" role="region" aria-label="Таблица инвентаря">
      <table class="items-table inventory-ref-table">
        <thead>
          <tr>
            ${columns.map(label => `<th scope="col">${label}</th>`).join("")}
          </tr>
        </thead>
        <tbody>
          ${items.map((item) => {
            const rareClass = rarityClass(item?.rarity);
            const itemId = getInventoryItemId(item);
            const equippedSlot = getEquippedSlotForItem(itemId);
            return `
              <tr class="inventory-ref-table-row">
                <td data-label="${columns[0]}">
                  <div class="item-name ${escapeHtml(rareClass)}">${escapeHtml(safeText(item?.name, "Без названия"))}</div>
                  ${item?.description ? `<div class="muted inventory-ref-table-desc">${escapeHtml(clampText(item.description, 96))}</div>` : ""}
                </td>
                <td data-label="${columns[1]}">${escapeHtml(inventoryCategoryLabel(item?.category))}</td>
                <td data-label="${columns[2]}" class="${escapeHtml(rareClass)}">${escapeHtml(rarityLabel(item?.rarity))}</td>
                <td data-label="${columns[3]}">${escapeHtml(safeText(item?.quantity, "1"))}</td>
                <td data-label="${columns[4]}">${escapeHtml(formatPriceLabel(item))}</td>
                <td data-label="${columns[5]}">${equippedSlot ? escapeHtml(resolveSlotLabel(equippedSlot)) : "—"}</td>
                <td data-label="${columns[6]}">${renderCabinetInventoryItemActions(item)}</td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderInventoryList(items) {
  const filtered = getCabinetFilteredInventory(items);

  if (!filtered.length) {
    const empty = !items.length;
    return `
      <div class="inventory-ref-empty cab-actions">
        <h3 role="status">${empty ? "В сумке пока пусто" : "Нет подходящих предметов"}</h3>
        <p>${empty ? "Здесь появятся купленные и добавленные предметы." : "Попробуйте другой запрос или снимите ограничения."}</p>
        ${empty ? "" : '<button type="button" class="btn btn-primary" data-bag-empty="reset">Сбросить поиск и фильтры</button>'}
      </div>
    `;
  }

  const header = `<div class="bag-total">Найдено позиций · ${filtered.length}</div>`;

  if (CABINET_INVENTORY_STATE.viewMode === "table") {
    return `<section class="inventory-ref-results">${header}${renderCabinetInventoryTable(filtered)}</section>`;
  }

  if (CABINET_INVENTORY_STATE.viewMode === "inventory") {
    return `
      <section class="inventory-ref-results">
        ${header}
        <div class="inventory-ref-list">
          ${filtered.map((item) => renderCabinetInventoryCard(item)).join("")}
        </div>
      </section>
    `;
  }

  return `<section class="inventory-ref-results">${header}${renderCabinetInventoryGrid(filtered)}</section>`;
}

function renderCabinetInventory() {
  const container = getEl("cabinet-inventory");
  if (!container) return;

  ensureCabinetInventoryStateDefaults();
  const inventory = getInventoryState();

  container.innerHTML = `
    <div class="inventory-ref-shell">
      ${renderInventorySummary(inventory)}
      <div class="inventory-ref-workspace">
        <main class="inventory-ref-main">
          ${renderInventoryToolbar()}
          ${renderCustomItemForm()}
          <div class="bag-browser">
            ${!inventory.length || CABINET_INVENTORY_STATE.filtersVisible ? "" : renderInventoryCategoryTabs(inventory)}
            <div id="cabinetInventoryResults">
              ${renderInventoryList(inventory)}
            </div>
          </div>
        </main>
        ${renderEquipmentPanel(inventory)}
      </div>
    </div>
  `;

  bindInventoryActions();
}

function patchCabinetInventoryResults() {
  const container = getEl("cabinetInventoryResults");
  if (!container) {
    renderCabinetInventory();
    finalizeCabinetActiveModule();
    return;
  }

  container.innerHTML = renderInventoryList(getInventoryState());
  bindInventoryActions();
}

function bindCabinetInventoryFilter(id, stateKey, normalizer = (value) => value) {
  const el = getEl(id);
  if (!el || el.dataset.boundCabinetInventoryFilter === "1") return;
  el.dataset.boundCabinetInventoryFilter = "1";

  if (id === "cabinetInventorySearch") {
    el.addEventListener("input", () => {
      CABINET_INVENTORY_STATE[stateKey] = normalizer(el.value);
      clearTimeout(CABINET_INVENTORY_STATE.searchRenderTimer);
      CABINET_INVENTORY_STATE.searchRenderTimer = window.setTimeout(() => {
        patchCabinetInventoryResults();
      }, 80);
    });
    return;
  }

  el.addEventListener("change", () => {
    CABINET_INVENTORY_STATE[stateKey] = normalizer(el.value);
    renderCabinetInventory();
  });
}

function bindInventoryActions() {
  const emptyAction = document.querySelector("#cabinetInventoryResults [data-bag-empty]");
  if (emptyAction) emptyAction.onclick = () => {
    clearTimeout(CABINET_INVENTORY_STATE.searchRenderTimer);
    Object.assign(CABINET_INVENTORY_STATE, {
      search: "", category: "", magic: "", rarity: "", equippedOnly: false,
    });
    renderCabinetInventory();
    getEl("cabinetInventorySearch")?.focus();
  };
  const tiles = document.querySelector("#cabinetInventoryResults .bag-tiles");
  if (tiles && !tiles.dataset.bound) {
    tiles.dataset.bound = "1";
    const layout = tiles.parentElement;
    const select = (id, keyboard = false) => {
      const previous = CABINET_INVENTORY_STATE.selectedItemId;
      CABINET_INVENTORY_STATE.selectedItemId = id;
      patchCabinetInventoryResults();
      const root = getEl("cabinetInventoryResults");
      const button = root.querySelector(`[data-bag-item="${id ?? previous}"]`);
      const detail = root.querySelector(".bag-details");
      if (detail && (keyboard || getComputedStyle(detail).position !== "sticky")) {
        detail.querySelector(".bag-close").focus({ preventScroll: true });
        detail.scrollIntoView({ block: "start" });
      } else {
        button?.focus({ preventScroll: true });
        button?.scrollIntoView({ block: "nearest" });
      }
    };
    layout.addEventListener("click", event => {
      const button = event.target.closest("[data-bag-item]");
      if (button) select(button.getAttribute("aria-expanded") === "true" ? null : Number(button.dataset.bagItem), event.detail === 0);
      else if (event.target.closest(".bag-close")) select(null);
    });
    layout.addEventListener("keydown", event => {
      if (event.key === "Escape" && layout.querySelector(".bag-details") && !event.target.matches("select")) {
        event.stopPropagation();
        select(null);
      }
    });
  }

  ensureCabinetInventoryStateDefaults();
  bindCustomItemNumberGuards();
  bindCustomItemDraftInputs();

  const refreshBtn = getEl("cabinetRefreshInventoryBtn");
  if (refreshBtn && refreshBtn.dataset.boundRefreshInventory !== "1") {
    refreshBtn.dataset.boundRefreshInventory = "1";
    refreshBtn.addEventListener("click", () => {
      syncInventoryToUi();
      renderCabinetInventory();
      showToast("Инвентарь в кабинете обновлён");
    });
  }

  const addCustomBtn = getEl("cabinetAddCustomItemBtn");
  if (addCustomBtn && addCustomBtn.dataset.boundAddCustom !== "1") {
    addCustomBtn.dataset.boundAddCustom = "1";
    addCustomBtn.addEventListener("click", () => {
      CABINET_INVENTORY_STATE.customFormOpen = !CABINET_INVENTORY_STATE.customFormOpen;
      renderCabinetInventory();
      const field = getEl("customItemName");
      (field || getEl("cabinetAddCustomItemBtn"))?.focus({ preventScroll: true });
      if (field) getEl("cabinetCustomItemFormBlock")?.scrollIntoView({ block: "start" });
    });
  }

  const toggleFiltersBtn = getEl("cabinetToggleInventoryFiltersBtn");
  if (toggleFiltersBtn && toggleFiltersBtn.dataset.boundToggleFilters !== "1") {
    toggleFiltersBtn.dataset.boundToggleFilters = "1";
    toggleFiltersBtn.addEventListener("click", () => {
      CABINET_INVENTORY_STATE.filtersVisible = !CABINET_INVENTORY_STATE.filtersVisible;
      renderCabinetInventory();
      getEl("cabinetToggleInventoryFiltersBtn")?.focus({ preventScroll: true });
    });
  }

  const toggleEquipmentBtn = getEl("cabinetToggleEquipmentBtn");
  if (toggleEquipmentBtn && toggleEquipmentBtn.dataset.boundToggleEquipment !== "1") {
    toggleEquipmentBtn.dataset.boundToggleEquipment = "1";
    toggleEquipmentBtn.addEventListener("click", () => {
      CABINET_INVENTORY_STATE.equipmentVisible = !CABINET_INVENTORY_STATE.equipmentVisible;
      renderCabinetInventory();
    });
  }

  bindCabinetInventoryFilter("cabinetInventorySearch", "search", (value) => String(value || ""));
  bindCabinetInventoryFilter("cabinetInventoryRarity", "rarity", (value) => String(value || "").trim().toLowerCase());
  bindCabinetInventoryFilter("cabinetInventoryMagic", "magic", (value) => String(value || "").trim().toLowerCase());
  bindCabinetInventoryFilter("cabinetInventoryCategory", "category", (value) => String(value || "").trim().toLowerCase());
  bindCabinetInventoryFilter("cabinetInventorySort", "sort", (value) => String(value || "name"));
  bindCabinetInventoryFilter("cabinetInventoryViewMode", "viewMode", (value) => String(value || "inventory"));

  document.querySelectorAll("[data-cabinet-inventory-category-tab]").forEach((btn) => {
    if (btn.dataset.boundCabinetInventoryCategoryTab === "1") return;
    btn.dataset.boundCabinetInventoryCategoryTab = "1";
    btn.addEventListener("click", () => {
      CABINET_INVENTORY_STATE.category = String(btn.dataset.cabinetInventoryCategoryTab || "").trim().toLowerCase();
      renderCabinetInventory();
      const current = document.querySelector("#cabinet-inventory .inventory-ref-category-tab.active");
      current?.focus({ preventScroll: true });
      current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });

  const equippedOnly = getEl("cabinetInventoryEquippedOnly");
  if (equippedOnly && equippedOnly.dataset.boundCabinetInventoryEquippedOnly !== "1") {
    equippedOnly.dataset.boundCabinetInventoryEquippedOnly = "1";
    equippedOnly.addEventListener("change", () => {
      CABINET_INVENTORY_STATE.equippedOnly = Boolean(equippedOnly.checked);
      renderCabinetInventory();
    });
  }

  const saveCustomBtn = getEl("cabinetSaveCustomItemBtn");
  if (saveCustomBtn && saveCustomBtn.dataset.boundSaveCustomItem !== "1") {
    saveCustomBtn.dataset.boundSaveCustomItem = "1";
    saveCustomBtn.addEventListener("click", async () => {
      try {
        await addCustomInventoryItem();
      } catch (error) {
        console.error(error);
        showToast(error?.message || "Не удалось добавить кастомный предмет");
      }
    });
  }

  const resetCustomBtn = getEl("cabinetResetCustomItemBtn");
  if (resetCustomBtn && resetCustomBtn.dataset.boundResetCustomItem !== "1") {
    resetCustomBtn.dataset.boundResetCustomItem = "1";
    resetCustomBtn.addEventListener("click", () => {
      resetCustomItemFormValues();
      showToast("Форма кастомного предмета очищена");
    });
  }

  document.querySelectorAll("[data-cabinet-item-plus]").forEach((btn) => {
    if (btn.dataset.boundCabinetItemPlus === "1") return;
    btn.dataset.boundCabinetItemPlus = "1";
    btn.addEventListener("click", async () => {
      await changeInventoryQuantity(Number(btn.dataset.cabinetItemPlus), 1);
    });
  });

  document.querySelectorAll("[data-cabinet-item-minus]").forEach((btn) => {
    if (btn.dataset.boundCabinetItemMinus === "1") return;
    btn.dataset.boundCabinetItemMinus = "1";
    btn.addEventListener("click", async () => {
      await changeInventoryQuantity(Number(btn.dataset.cabinetItemMinus), -1);
    });
  });

  document.querySelectorAll("[data-cabinet-item-remove]").forEach((btn) => {
    if (btn.dataset.boundCabinetItemRemove === "1") return;
    btn.dataset.boundCabinetItemRemove = "1";
    btn.addEventListener("click", async () => {
      const itemId = Number(btn.dataset.cabinetItemRemove);
      if (!confirm("Удалить предмет из инвентаря?")) return;
      await removeInventoryEntryFromCabinet(itemId);
    });
  });

  document.querySelectorAll("[data-cabinet-open-desc]").forEach((btn) => {
    if (btn.dataset.boundCabinetOpenDesc === "1") return;
    btn.dataset.boundCabinetOpenDesc = "1";
    btn.addEventListener("click", () => {
      const item = findInventoryItemById(Number(btn.dataset.cabinetOpenDesc));
      openCabinetItemDescription(item);
    });
  });

  document.querySelectorAll("[data-cabinet-slot-select]").forEach((select) => {
    if (select.dataset.boundCabinetSlotSelect === "1") return;
    select.dataset.boundCabinetSlotSelect = "1";
    select.addEventListener("change", () => {
      CABINET_INVENTORY_STATE.slotSelections[Number(select.dataset.cabinetSlotSelect)] = String(select.value || "main_hand");
    });
  });

  document.querySelectorAll("[data-cabinet-equip-item]").forEach((btn) => {
    if (btn.dataset.boundCabinetEquipItem === "1") return;
    btn.dataset.boundCabinetEquipItem = "1";
    btn.addEventListener("click", async () => {
      const itemId = Number(btn.dataset.cabinetEquipItem);
      const selectedSlot = CABINET_INVENTORY_STATE.slotSelections[itemId] || inferItemSlotOptions(findInventoryItemById(itemId))[0] || "main_hand";
      const ok = equipInventoryItem(itemId, selectedSlot);
      if (!ok) return;
      await tryPersistInventoryToServer();
      renderCabinetInventory();
    });
  });

  document.querySelectorAll("[data-cabinet-unequip-item]").forEach((btn) => {
    if (btn.dataset.boundCabinetUnequipItem === "1") return;
    btn.dataset.boundCabinetUnequipItem = "1";
    btn.addEventListener("click", async () => {
      const itemId = Number(btn.dataset.cabinetUnequipItem);
      const slotKey = getEquippedSlotForItem(itemId);
      if (!slotKey) return;
      unequipSlot(slotKey);
      await tryPersistInventoryToServer();
      renderCabinetInventory();
    });
  });

  document.querySelectorAll("[data-cabinet-unequip-slot]").forEach((btn) => {
    if (btn.dataset.boundCabinetUnequipSlot === "1") return;
    btn.dataset.boundCabinetUnequipSlot = "1";
    btn.addEventListener("click", async () => {
      unequipSlot(String(btn.dataset.cabinetUnequipSlot || ""));
      await tryPersistInventoryToServer();
      renderCabinetInventory();
    });
  });

  document.querySelectorAll("[data-cabinet-sell-item]").forEach((btn) => {
    if (btn.dataset.boundCabinetSellItem === "1") return;
    btn.dataset.boundCabinetSellItem = "1";
    btn.addEventListener("click", async () => {
      const itemId = Number(btn.dataset.cabinetSellItem);
      const item = findInventoryItemById(itemId);
      const itemQuantity = Math.max(1, safeNumber(item?.quantity, 1));
      const ok = confirm(`Продать 1 × ${item?.name || "предмет"}?`);
      if (!ok) return;
      const result = await window.sellItem?.(itemId, 1, { reopenTraderModal: false });
      if (!result?.success) return;
      if (itemQuantity <= 1) {
        unequipItemFromAllSlots(itemId);
      }
      renderCabinetInventory();
    });
  });
}


// ------------------------------------------------------------
// 📁 FILES / PARTY ARCHIVE
// ------------------------------------------------------------
function getFilesStorageKey() {
  return getUserScopedKey("cabinetFiles");
}

function saveFilesLocal(items) {
  try {
    localStorage.setItem(getFilesStorageKey(), JSON.stringify(items));
  } catch (_) {}
}

function loadFilesLocal() {
  try {
    const raw = localStorage.getItem(getFilesStorageKey());
    if (!raw) return null;
    const parsed = tryParseJson(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildFileId() {
  return `file_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeFileCategory(type = "", name = "", fallback = "") {
  const explicit = String(fallback || "").trim().toLowerCase();
  if (["image", "map", "document", "handout", "audio", "archive", "other"].includes(explicit)) return explicit;

  const mime = String(type || "").trim().toLowerCase();
  const filename = String(name || "").trim().toLowerCase();

  if (mime.startsWith("image/")) return filename.includes("map") || filename.includes("карта") ? "map" : "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.includes("pdf") || mime.includes("document") || mime.includes("text") || /\.(pdf|docx?|txt|md|rtf)$/i.test(filename)) return "document";
  if (/\.(zip|rar|7z|tar|gz)$/i.test(filename)) return "archive";
  if (filename.includes("handout") || filename.includes("раздат") || filename.includes("улика")) return "handout";
  if (filename.includes("map") || filename.includes("карта")) return "map";

  return "other";
}

function normalizeFileVisibility(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (["private", "party", "gm"].includes(raw)) return raw;
  return "private";
}

function fileVisibilityLabel(value = "") {
  const map = {
    private: "Личное",
    party: "Партия",
    gm: "ГМ",
  };
  return map[normalizeFileVisibility(value)] || "Личное";
}

function fileCategoryLabel(category = "") {
  const map = {
    image: "Изображения",
    map: "Карты",
    document: "Документы",
    handout: "Handouts",
    audio: "Аудио",
    archive: "Архивы",
    other: "Прочее",
  };
  return map[normalizeFileCategory("", "", category)] || "Прочее";
}

function fileCategoryIcon(category = "", type = "", name = "") {
  const normalized = normalizeFileCategory(type, name, category);
  const map = {
    image: "◈",
    map: "⌖",
    document: "☷",
    handout: "✦",
    audio: "♪",
    archive: "▣",
    other: "◇",
  };
  return map[normalized] || "◇";
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || "").trim()).filter(Boolean);
  }
  return String(value || "")
    .split(/[;,\n\r]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function serializeTags(tags) {
  return normalizeTags(tags).join(", ");
}

function normalizeCabinetFile(item, index = 0) {
  if (!item || typeof item !== "object") {
    return {
      id: buildFileId(),
      name: `file_${index + 1}`,
      dataUrl: "",
      type: "",
      size: 0,
      category: "other",
      visibility: "private",
      note: "",
      tags: [],
      is_pinned: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  }

  const name = safeText(item.name || item.filename || item.title, `file_${index + 1}`);
  const type = safeText(item.type || item.mime_type || item.mime, "");
  const category = normalizeFileCategory(type, name, item.category || item.kind || item.file_category);
  const createdAt = safeText(item.created_at || item.createdAt, new Date().toISOString());

  return {
    id: item.id || item.uuid || item._id || buildFileId(),
    name,
    dataUrl: safeText(item.dataUrl || item.data_url || item.url || item.href || item.src || "", ""),
    type,
    size: Math.max(0, safeNumber(item.size || item.size_bytes, 0)),
    category,
    visibility: normalizeFileVisibility(item.visibility || item.access || item.scope),
    note: safeText(item.note || item.description || item.caption || item.comment || "", ""),
    tags: normalizeTags(item.tags),
    is_pinned: Boolean(item.is_pinned || item.pinned || item.favorite),
    created_at: createdAt,
    updated_at: safeText(item.updated_at || item.updatedAt, createdAt),
  };
}

function getFileById(fileId) {
  return FILES_STATE.items.find((file) => String(file.id) === String(fileId)) || null;
}

function ensureSelectedFileIsValid() {
  if (FILES_STATE.selectedFileId && getFileById(FILES_STATE.selectedFileId)) return;
  FILES_STATE.selectedFileId = FILES_STATE.items[0]?.id || "";
}

function getSelectedFile() {
  ensureSelectedFileIsValid();
  return getFileById(FILES_STATE.selectedFileId);
}

function normalizeFilesSearch(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[.,:;!?()[\]{}"«»'`~_+=\\/|<>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fileSearchBlob(file) {
  return normalizeFilesSearch([
    file?.name,
    file?.type,
    file?.category,
    file?.visibility,
    file?.note,
    ...(Array.isArray(file?.tags) ? file.tags : []),
  ].filter(Boolean).join(" "));
}

function focusFilesSearchAfterRender(caretPosition = null) {
  requestAnimationFrame(() => {
    const field = getEl("cabinetFilesSearchInput");
    if (!field) return;

    field.focus({ preventScroll: true });

    const length = field.value.length;
    const pos = Number.isFinite(Number(caretPosition))
      ? Math.max(0, Math.min(length, Number(caretPosition)))
      : length;

    try {
      field.setSelectionRange(pos, pos);
    } catch {
      // No-op for browser edge cases.
    }
  });
}

function getFilteredFiles() {
  const search = normalizeFilesSearch(FILES_STATE.filters.search);
  const searchTokens = search ? search.split(" ").filter(Boolean) : [];
  const category = String(FILES_STATE.filters.category || "all");
  const visibility = String(FILES_STATE.filters.visibility || "all");
  const sort = String(FILES_STATE.filters.sort || "newest");

  const filtered = FILES_STATE.items.filter((file) => {
    if (category !== "all" && file.category !== category) return false;
    if (visibility !== "all" && file.visibility !== visibility) return false;
    if (searchTokens.length) {
      const haystack = fileSearchBlob(file);
      if (!searchTokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
    if (sort === "name") return String(a.name || "").localeCompare(String(b.name || ""), "ru");
    if (sort === "size_desc") return Number(b.size || 0) - Number(a.size || 0);
    if (sort === "size_asc") return Number(a.size || 0) - Number(b.size || 0);
    if (sort === "oldest") return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });

  return filtered;
}

async function loadFiles() {
  let data = await apiGet("/player/profile");
  let source = "api";

  let items = [];

  if (Array.isArray(data)) {
    items = data;
  } else if (Array.isArray(data?.files)) {
    items = data.files;
  } else if (Array.isArray(data?.cabinet_files)) {
    items = data.cabinet_files;
  } else if (Array.isArray(data?.player_files)) {
    items = data.player_files;
  } else if (Array.isArray(data?.profile?.files)) {
    items = data.profile.files;
  } else if (Array.isArray(data?.profile?.cabinet_files)) {
    items = data.profile.cabinet_files;
  }

  if (!items.length) {
    const local = loadFilesLocal();
    if (Array.isArray(local) && local.length) {
      items = local;
      source = "local";
    }
  }

  FILES_STATE.items = (Array.isArray(items) ? items : []).map(normalizeCabinetFile);
  FILES_STATE.loaded = true;
  FILES_STATE.source = FILES_STATE.items.length ? source : source === "api" ? "api" : "empty";
  FILES_STATE.draggedIndex = null;
  ensureSelectedFileIsValid();

  renderFiles();
}

async function saveFiles() {
  FILES_STATE.isSaving = true;
  saveFilesLocal(FILES_STATE.items);

  try {
    await apiWrite(
      "/player/profile",
      {
        files: FILES_STATE.items,
        cabinet_files: FILES_STATE.items,
        player_files: FILES_STATE.items,
      },
      ["POST", "PUT", "PATCH"]
    );

    FILES_STATE.source = "api";
  } catch (_) {
    FILES_STATE.source = "local";
  }

  FILES_STATE.lastSavedAt = new Date().toISOString();
  FILES_STATE.isSaving = false;
}

async function handleFileUpload(fileList, defaults = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) {
    showToast("Файлы не выбраны");
    return;
  }

  const prepared = [];

  for (const file of files) {
    const dataUrl = await readFileAsDataUrl(file);

    prepared.push(
      normalizeCabinetFile({
        id: buildFileId(),
        name: file.name,
        dataUrl,
        type: file.type,
        size: file.size,
        category: defaults.category || normalizeFileCategory(file.type, file.name),
        visibility: defaults.visibility || "private",
        tags: defaults.tags || [],
        note: defaults.note || "",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
    );
  }

  FILES_STATE.items = [...prepared, ...FILES_STATE.items];
  FILES_STATE.selectedFileId = prepared[0]?.id || FILES_STATE.selectedFileId;
  await saveFiles();
  renderFiles();

  prepared.forEach((file) => {
    emitCabinetHistory({
      scope: "files",
      type: "file_upload",
      action: "file_upload",
      title: `Загружен файл: ${file.name}`,
      message: `Тип: ${fileTypeLabel(file.type)} • Категория: ${fileCategoryLabel(file.category)} • Размер: ${formatBytes(file.size)}`,
      file_name: file.name,
      size: formatBytes(file.size),
    });
  });

  showToast(`Загружено файлов: ${prepared.length}`);
}

async function updateCabinetFile(fileId, patch = {}) {
  let changed = null;
  FILES_STATE.items = FILES_STATE.items.map((file) => {
    if (String(file.id) !== String(fileId)) return file;
    changed = normalizeCabinetFile({
      ...file,
      ...patch,
      updated_at: new Date().toISOString(),
    });
    return changed;
  });

  if (!changed) {
    showToast("Файл не найден");
    return null;
  }

  FILES_STATE.selectedFileId = changed.id;
  await saveFiles();
  renderFiles();

  emitCabinetHistory({
    scope: "files",
    type: "file_update",
    action: "file_update",
    title: `Обновлён файл: ${changed.name}`,
    message: `Категория: ${fileCategoryLabel(changed.category)} • Доступ: ${fileVisibilityLabel(changed.visibility)}`,
    file_name: changed.name,
    size: formatBytes(changed.size),
  });

  showToast("Файл обновлён");
  return changed;
}

async function removeCabinetFile(fileId) {
  const index = FILES_STATE.items.findIndex((file) => String(file.id) === String(fileId));
  if (index < 0) {
    showToast("Файл не найден");
    return;
  }

  const [removed] = FILES_STATE.items.splice(index, 1);
  if (FILES_STATE.selectedFileId === removed.id) {
    FILES_STATE.selectedFileId = FILES_STATE.items[0]?.id || "";
  }

  await saveFiles();
  renderFiles();

  emitCabinetHistory({
    scope: "files",
    type: "file_delete",
    action: "file_delete",
    title: `Удалён файл: ${removed.name}`,
    message: `Размер: ${formatBytes(removed.size)}`,
    file_name: removed.name,
    size: formatBytes(removed.size),
  });

  showToast(`Удалён файл: ${removed.name}`);
}

async function moveCabinetFile(fromIndex, toIndex) {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= FILES_STATE.items.length ||
    toIndex >= FILES_STATE.items.length
  ) {
    return;
  }

  const copy = [...FILES_STATE.items];
  const [moved] = copy.splice(fromIndex, 1);
  copy.splice(toIndex, 0, moved);

  FILES_STATE.items = copy;
  await saveFiles();
  renderFiles();

  emitCabinetHistory({
    scope: "files",
    type: "file_reorder",
    action: "file_reorder",
    title: `Изменён порядок файлов`,
    message: `Файл: ${moved.name}`,
    file_name: moved.name,
  });
}

function renderFilesHero() {
  return `
    <section class="cabinet-block cab-panel files-ref-hero files-ref-hero-round105">
      <div class="files-ref-hero-main">
        <h2 class="cab-title">Файлы кампании</h2>
      </div>

      <div class="files-ref-hero-actions cab-actions">
        <button class="btn btn-primary" type="button" id="cabinetFilesUploadBtn">＋ Загрузить</button>
        <button class="btn" type="button" id="cabinetFilesRefreshBtn">Обновить</button>
        <button class="btn" type="button" id="cabinetFilesToggleUploadBtn" aria-expanded="${FILES_STATE.ui.uploadOpen}">${FILES_STATE.ui.uploadOpen ? "Скрыть зону" : "Перетаскивание"}</button>
        <input type="file" id="cabinetFileInput" multiple hidden />
      </div>

    </section>
  `;
}

function renderFilesDropzone() {
  if (!FILES_STATE.ui.uploadOpen) return "";

  return `
    <section class="cabinet-block files-ref-upload files-ref-upload-round105" id="cabinetFilesDropzone">
      <div class="files-ref-upload-icon">⇪</div>
      <div class="files-ref-upload-copy">
        <h4>Перетащи файлы сюда</h4>
        <p class="muted">Нажми «Загрузить» или перетащи файлы сюда. Категория определится автоматически, её можно изменить справа.</p>
      </div>
      ${FILES_STATE.source === "local" ? '<p class="muted">Файлы сохраняются в этом браузере.</p>' : ""}
    </section>
  `;
}

function renderFilesFilters() {
  return `
    <section class="cabinet-block cab-panel cab-fields files-ref-toolbar files-ref-toolbar-round105">
      <label class="filter-group files-ref-search-group">
        <span>Поиск</span>
        <div class="files-ref-search-box">
          <input id="cabinetFilesSearchInput" type="search" placeholder="Название, тег, заметка..." value="${escapeHtml(FILES_STATE.filters.search)}" />
          <button
            class="files-ref-search-clear"
            type="button"
            id="cabinetFilesSearchClearBtn"
            title="Очистить поиск"
            ${FILES_STATE.filters.search ? "" : "hidden"}
          >×</button>
        </div>
      </label>

      <label class="filter-group">
        <span>Тип</span>
        <select id="cabinetFilesCategoryFilter">
          <option value="all" ${FILES_STATE.filters.category === "all" ? "selected" : ""}>Все</option>
          <option value="map" ${FILES_STATE.filters.category === "map" ? "selected" : ""}>Карты</option>
          <option value="image" ${FILES_STATE.filters.category === "image" ? "selected" : ""}>Изображения</option>
          <option value="document" ${FILES_STATE.filters.category === "document" ? "selected" : ""}>Документы</option>
          <option value="handout" ${FILES_STATE.filters.category === "handout" ? "selected" : ""}>Раздаточные материалы</option>
          <option value="audio" ${FILES_STATE.filters.category === "audio" ? "selected" : ""}>Аудио</option>
          <option value="archive" ${FILES_STATE.filters.category === "archive" ? "selected" : ""}>Архивы</option>
          <option value="other" ${FILES_STATE.filters.category === "other" ? "selected" : ""}>Прочее</option>
        </select>
      </label>

      <label class="filter-group">
        <span>Доступ</span>
        <select id="cabinetFilesVisibilityFilter">
          <option value="all" ${FILES_STATE.filters.visibility === "all" ? "selected" : ""}>Любой</option>
          <option value="private" ${FILES_STATE.filters.visibility === "private" ? "selected" : ""}>Личное</option>
          <option value="party" ${FILES_STATE.filters.visibility === "party" ? "selected" : ""}>Партия</option>
          <option value="gm" ${FILES_STATE.filters.visibility === "gm" ? "selected" : ""}>ГМ</option>
        </select>
      </label>

      <label class="filter-group">
        <span>Сортировка</span>
        <select id="cabinetFilesSortSelect">
          <option value="newest" ${FILES_STATE.filters.sort === "newest" ? "selected" : ""}>Новые сверху</option>
          <option value="oldest" ${FILES_STATE.filters.sort === "oldest" ? "selected" : ""}>Старые сверху</option>
          <option value="name" ${FILES_STATE.filters.sort === "name" ? "selected" : ""}>По имени</option>
          <option value="size_desc" ${FILES_STATE.filters.sort === "size_desc" ? "selected" : ""}>Большие</option>
          <option value="size_asc" ${FILES_STATE.filters.sort === "size_asc" ? "selected" : ""}>Маленькие</option>
        </select>
      </label>
    </section>
  `;
}

function renderFilesList(files) {
  if (!FILES_STATE.items.length) {
    return `
      <section class="cabinet-block files-ref-empty">
        <div class="files-ref-empty-icon">▣</div>
        <h3>Архив пока пуст</h3>
        <p>Загрузи карту, handout, изображение или документ — файл появится в списке и запишется в историю действий.</p>
        <button class="btn btn-primary" type="button" data-files-trigger-upload="1">Загрузить первый файл</button>
      </section>
    `;
  }

  if (!files.length) {
    return `
      <section class="cabinet-block files-ref-empty">
        <div class="files-ref-empty-icon">⌕</div>
        <h3>Файлы не найдены</h3>
        <p>Попробуй очистить поиск или сменить фильтр типа/доступа.</p>
      </section>
    `;
  }

  return `
    <section class="cabinet-block files-ref-list-card">
      <div class="files-ref-list-head">
        <h4>Файлы · ${files.length}</h4>
        <button type="button" class="btn" id="fileViewSwitch">${FILES_STATE.ui.grid ? "Список" : "Сетка"}</button>
      </div>

      <div class="files-ref-list ${FILES_STATE.ui.grid ? "file-grid" : ""}" id="cabinetFilesList">
        ${files.map((file) => renderFileRow(file)).join("")}
      </div>
    </section>
  `;
}

function renderFileRow(file) {
  const originalIndex = FILES_STATE.items.findIndex((entry) => String(entry.id) === String(file.id));
  const selected = FILES_STATE.ui.preview && String(file.id) === String(FILES_STATE.selectedFileId);
  const thumb = FILES_STATE.ui.grid && file.dataUrl && file.type.startsWith("image/");
  return `
    <button
      type="button"
      class="files-ref-row ${selected ? "files-ref-row-active" : ""} cabinet-file-item"
      draggable="true"
      data-file-select="${escapeHtml(file.id)}"
      data-file-id="${escapeHtml(file.id)}"
      data-file-index="${escapeHtml(String(originalIndex))}"
    >
      <span class="files-ref-row-icon">${thumb ? `<img alt="" loading="lazy" src="${escapeHtml(file.dataUrl)}">` : escapeHtml(fileCategoryIcon(file.category, file.type, file.name))}</span>
      <span class="files-ref-row-main">
        <strong>${escapeHtml(file.name)}</strong>
        <small>
          ${escapeHtml(fileCategoryLabel(file.category))}
          • ${escapeHtml(formatBytes(file.size))}
          ${FILES_STATE.ui.grid ? "" : "• "+escapeHtml(formatDateTime(file.created_at))}
        </small>
      </span>
      <span class="files-ref-row-tags">
        ${file.is_pinned ? `<i>Закреплено</i>` : ""}
        <i>${escapeHtml(fileVisibilityLabel(file.visibility))}</i>
      </span>
    </button>
  `;
}

function renderFilesDetailPanel() {
  const file = getSelectedFile();

  if (!file) {
    return `
      <aside class="cabinet-block files-ref-detail files-ref-detail-empty">
        <div class="files-ref-detail-icon">◇</div>
        <h3>Файл не выбран</h3>
        <p class="muted">Выбери файл из архива, чтобы увидеть детали, скачать или изменить подпись.</p>
      </aside>
    `;
  }

  const isPreviewImage = String(file.type || "").startsWith("image/") || file.category === "image" || file.category === "map";
  const tagsText = serializeTags(file.tags);

  return `
    <aside class="cabinet-block files-ref-detail">
      <button type="button" id="closeFilePreview" class="btn">← К файлам</button>
      <div class="files-ref-detail-head">
        <span class="files-ref-detail-icon">${escapeHtml(fileCategoryIcon(file.category, file.type, file.name))}</span>
        <div>
          <div class="files-ref-kicker">Выбранный файл</div>
          <h3>${escapeHtml(file.name)}</h3>
        </div>
      </div>

      <div class="files-ref-preview">
        ${isPreviewImage && file.dataUrl
          ? `<img src="${escapeHtml(file.dataUrl)}" alt="${escapeHtml(file.name)}" />`
          : `<div class="files-ref-preview-placeholder"><span>${escapeHtml(fileCategoryIcon(file.category, file.type, file.name))}</span><strong>${escapeHtml(fileCategoryLabel(file.category))}</strong></div>`}
      </div>

      <div class="files-ref-detail-meta">
        <span>Тип: <strong>${escapeHtml(fileTypeLabel(file.type))}</strong></span>
        <span>Размер: <strong>${escapeHtml(formatBytes(file.size))}</strong></span>
        <span>Доступ: <strong>${escapeHtml(fileVisibilityLabel(file.visibility))}</strong></span>
        <span>Добавлен: <strong>${escapeHtml(formatDateTime(file.created_at))}</strong></span>
      </div>

      ${file.note ? `<p class="file-note">${escapeHtml(file.note)}</p>` : ""}
      <details class="file-edit"><summary>Изменить сведения</summary>
      <div class="files-ref-edit-grid">
        <label class="filter-group">
          <span>Название</span>
          <input id="cabinetFileNameInput" type="text" value="${escapeHtml(file.name)}" />
        </label>

        <label class="filter-group">
          <span>Категория</span>
          <select id="cabinetFileCategoryInput">
            <option value="map" ${file.category === "map" ? "selected" : ""}>Карта</option>
            <option value="image" ${file.category === "image" ? "selected" : ""}>Изображение</option>
            <option value="document" ${file.category === "document" ? "selected" : ""}>Документ</option>
            <option value="handout" ${file.category === "handout" ? "selected" : ""}>Handout</option>
            <option value="audio" ${file.category === "audio" ? "selected" : ""}>Аудио</option>
            <option value="archive" ${file.category === "archive" ? "selected" : ""}>Архив</option>
            <option value="other" ${file.category === "other" ? "selected" : ""}>Прочее</option>
          </select>
        </label>

        <label class="filter-group">
          <span>Доступ</span>
          <select id="cabinetFileVisibilityInput">
            <option value="private" ${file.visibility === "private" ? "selected" : ""}>Личное</option>
            <option value="party" ${file.visibility === "party" ? "selected" : ""}>Партия</option>
            <option value="gm" ${file.visibility === "gm" ? "selected" : ""}>ГМ</option>
          </select>
        </label>

        <label class="inline-checkbox files-ref-pin-toggle">
          <input id="cabinetFilePinnedInput" type="checkbox" ${file.is_pinned ? "checked" : ""} />
          Закрепить
        </label>

        <label class="filter-group files-ref-full-span">
          <span>Теги</span>
          <input id="cabinetFileTagsInput" type="text" value="${escapeHtml(tagsText)}" placeholder="карта, город, улика" />
        </label>

        <label class="filter-group files-ref-full-span">
          <span>Заметка / подпись</span>
          <textarea id="cabinetFileNoteInput" rows="5" placeholder="Краткое описание, где используется и кому показывать...">${escapeHtml(file.note || "")}</textarea>
        </label>
      </div>

      <button class="btn btn-success" type="button" id="cabinetFileSaveDetailsBtn" data-file-save-details="${escapeHtml(file.id)}">Сохранить детали</button>
      </details>
      <div class="files-ref-detail-actions">
        ${file.dataUrl ? `<a class="btn" href="${escapeHtml(file.dataUrl)}" download="${escapeHtml(file.name)}">Скачать</a>` : ""}
        ${file.dataUrl ? `<button class="btn" type="button" data-file-open="${escapeHtml(file.id)}">Открыть</button>` : ""}
        <button class="btn" type="button" data-file-copy-name="${escapeHtml(file.id)}">Копировать имя</button>
        <button class="btn btn-danger" type="button" data-file-remove="${escapeHtml(file.id)}">Удалить</button>
      </div>
    </aside>
  `;
}

function renderFiles(options = {}) {
  const container = getEl("cabinet-files");
  if (!container) return;

  if (!FILES_STATE.loaded) {
    container.innerHTML = `
      ${renderFilesHero()}
      <div class="cabinet-block files-ref-empty">
        <p>Модуль файлов ещё не загружен.</p>
      </div>
    `;
    bindFilesActions();
    return;
  }

  const files = getFilteredFiles();
  if (!files.some(f => String(f.id) === String(FILES_STATE.selectedFileId))) FILES_STATE.ui.preview = false;
  container.innerHTML = `
    <div class="files-ref-shell files-ref-shell-round105 ${FILES_STATE.ui.preview ? "has-file-preview" : ""}">
      ${renderFilesHero()}
      ${renderFilesDropzone()}
      ${renderFilesFilters()}
      <div class="files-ref-layout files-ref-layout-round105">
        <main class="files-ref-main">
          ${renderFilesList(files)}
        </main>
        ${FILES_STATE.ui.preview ? renderFilesDetailPanel() : ""}
      </div>
    </div>
  `;

  bindFilesActions();

  if (options.preserveSearchFocus) {
    focusFilesSearchAfterRender(options.searchCaret);
  }
}


function bindFilesActions() {
  getEl("fileViewSwitch")?.addEventListener("click", () => {
    FILES_STATE.ui.grid = !FILES_STATE.ui.grid;
    renderFiles();
    getEl("fileViewSwitch")?.focus({preventScroll:true});
  });
  getEl("closeFilePreview")?.addEventListener("click", () => {
    FILES_STATE.ui.preview = false;
    renderFiles();
    document.querySelector(`[data-file-select="${CSS.escape(String(FILES_STATE.selectedFileId))}"]`)?.focus();
  });
  const refreshBtn = getEl("cabinetFilesRefreshBtn");
  if (refreshBtn && refreshBtn.dataset.boundFilesRefresh !== "1") {
    refreshBtn.dataset.boundFilesRefresh = "1";
    refreshBtn.addEventListener("click", async () => {
      await loadFiles();
      showToast("Файлы обновлены");
    });
  }

  const uploadBtn = getEl("cabinetFilesUploadBtn");
  const input = getEl("cabinetFileInput");

  if (uploadBtn && uploadBtn.dataset.boundFilesUploadBtn !== "1") {
    uploadBtn.dataset.boundFilesUploadBtn = "1";
    uploadBtn.addEventListener("click", () => {
      input?.click();
    });
  }

  document.querySelectorAll("[data-files-trigger-upload]").forEach((btn) => {
    if (btn.dataset.boundFilesTriggerUpload === "1") return;
    btn.dataset.boundFilesTriggerUpload = "1";
    btn.addEventListener("click", () => input?.click());
  });

  const toggleUploadBtn = getEl("cabinetFilesToggleUploadBtn");
  if (toggleUploadBtn && toggleUploadBtn.dataset.boundFilesToggleUpload !== "1") {
    toggleUploadBtn.dataset.boundFilesToggleUpload = "1";
    toggleUploadBtn.addEventListener("click", () => {
      FILES_STATE.ui.uploadOpen = !FILES_STATE.ui.uploadOpen;
      renderFiles();
    });
  }

  if (input && input.dataset.boundFilesInput !== "1") {
    input.dataset.boundFilesInput = "1";
    input.addEventListener("change", async () => {
      try {
        await handleFileUpload(input.files);
      } catch (error) {
        console.error(error);
        showToast("Не удалось загрузить файлы");
      } finally {
        input.value = "";
      }
    });
  }

  const dropzone = getEl("cabinetFilesDropzone");
  if (dropzone && dropzone.dataset.boundFilesDropzone !== "1") {
    dropzone.dataset.boundFilesDropzone = "1";
    dropzone.addEventListener("dragover", (event) => {
      event.preventDefault();
      dropzone.classList.add("files-ref-upload-dragover");
    });
    dropzone.addEventListener("dragleave", () => {
      dropzone.classList.remove("files-ref-upload-dragover");
    });
    dropzone.addEventListener("drop", async (event) => {
      event.preventDefault();
      dropzone.classList.remove("files-ref-upload-dragover");
      try {
        await handleFileUpload(event.dataTransfer?.files);
      } catch (error) {
        console.error(error);
        showToast("Не удалось загрузить файлы");
      }
    });
  }

  const searchInput = getEl("cabinetFilesSearchInput");
  if (searchInput && searchInput.dataset.boundFilesSearch !== "1") {
    searchInput.dataset.boundFilesSearch = "1";
    searchInput.addEventListener("input", () => {
      const caret = searchInput.selectionStart ?? searchInput.value.length;
      FILES_STATE.filters.search = searchInput.value || "";
      FILES_STATE.selectedFileId = getFilteredFiles()[0]?.id || FILES_STATE.selectedFileId;
      renderFiles({ preserveSearchFocus: true, searchCaret: caret });
    });
  }

  const clearSearchBtn = getEl("cabinetFilesSearchClearBtn");
  if (clearSearchBtn && clearSearchBtn.dataset.boundFilesSearchClear !== "1") {
    clearSearchBtn.dataset.boundFilesSearchClear = "1";
    clearSearchBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      FILES_STATE.filters.search = "";
      FILES_STATE.selectedFileId = getFilteredFiles()[0]?.id || "";
      renderFiles({ preserveSearchFocus: true, searchCaret: 0 });
    });
  }

  if (!filesKeyboardShortcutsBound) {
    document.addEventListener("keydown", (event) => {
      const isSearchHotkey = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
      if (!isSearchHotkey) return;

      const container = getEl("cabinet-files");
      if (!container || container.offsetParent === null) return;

      event.preventDefault();
      focusFilesSearchAfterRender();
    });
    filesKeyboardShortcutsBound = true;
  }

  const categoryFilter = getEl("cabinetFilesCategoryFilter");
  if (categoryFilter && categoryFilter.dataset.boundFilesCategory !== "1") {
    categoryFilter.dataset.boundFilesCategory = "1";
    categoryFilter.addEventListener("change", () => {
      FILES_STATE.filters.category = categoryFilter.value || "all";
      renderFiles();
    });
  }

  const visibilityFilter = getEl("cabinetFilesVisibilityFilter");
  if (visibilityFilter && visibilityFilter.dataset.boundFilesVisibility !== "1") {
    visibilityFilter.dataset.boundFilesVisibility = "1";
    visibilityFilter.addEventListener("change", () => {
      FILES_STATE.filters.visibility = visibilityFilter.value || "all";
      renderFiles();
    });
  }

  const sortSelect = getEl("cabinetFilesSortSelect");
  if (sortSelect && sortSelect.dataset.boundFilesSort !== "1") {
    sortSelect.dataset.boundFilesSort = "1";
    sortSelect.addEventListener("change", () => {
      FILES_STATE.filters.sort = sortSelect.value || "newest";
      renderFiles();
    });
  }

  document.querySelectorAll("[data-file-select]").forEach((btn) => {
    if (btn.dataset.boundFileSelect === "1") return;
    btn.dataset.boundFileSelect = "1";
    btn.addEventListener("click", () => {
      FILES_STATE.selectedFileId = btn.dataset.fileSelect || "";
      FILES_STATE.ui.preview = true;
      renderFiles();
      getEl("closeFilePreview")?.focus();
    });
  });

  const saveDetailsBtn = getEl("cabinetFileSaveDetailsBtn");
  if (saveDetailsBtn && saveDetailsBtn.dataset.boundFileSaveDetails !== "1") {
    saveDetailsBtn.dataset.boundFileSaveDetails = "1";
    saveDetailsBtn.addEventListener("click", async () => {
      const fileId = saveDetailsBtn.dataset.fileSaveDetails;
      await updateCabinetFile(fileId, {
        name: safeText(getEl("cabinetFileNameInput")?.value, "Файл"),
        category: normalizeFileCategory("", "", getEl("cabinetFileCategoryInput")?.value),
        visibility: normalizeFileVisibility(getEl("cabinetFileVisibilityInput")?.value),
        is_pinned: Boolean(getEl("cabinetFilePinnedInput")?.checked),
        tags: normalizeTags(getEl("cabinetFileTagsInput")?.value),
        note: safeText(getEl("cabinetFileNoteInput")?.value, ""),
      });
    });
  }

  document.querySelectorAll("[data-file-remove]").forEach((btn) => {
    if (btn.dataset.boundFileRemove !== "1") {
      btn.dataset.boundFileRemove = "1";
      btn.addEventListener("click", async (event) => {
        event.stopPropagation();
        const ok = confirm("Удалить файл?");
        if (!ok) return;

        const id = btn.dataset.fileRemove;
        await removeCabinetFile(id);
      });
    }
  });

  document.querySelectorAll("[data-file-open]").forEach((btn) => {
    if (btn.dataset.boundFileOpen === "1") return;
    btn.dataset.boundFileOpen = "1";
    btn.addEventListener("click", () => {
      const file = getFileById(btn.dataset.fileOpen);
      if (!file?.dataUrl) return;
      try {
        window.open(file.dataUrl, "_blank", "noopener,noreferrer");
      } catch (_) {
        showToast("Не удалось открыть файл");
      }
    });
  });

  document.querySelectorAll("[data-file-copy-name]").forEach((btn) => {
    if (btn.dataset.boundFileCopyName === "1") return;
    btn.dataset.boundFileCopyName = "1";
    btn.addEventListener("click", async () => {
      const file = getFileById(btn.dataset.fileCopyName);
      if (!file) return;
      try {
        await navigator.clipboard?.writeText(file.name);
        showToast("Имя файла скопировано");
      } catch (_) {
        showToast(file.name);
      }
    });
  });

  document.querySelectorAll(".cabinet-file-item").forEach((item) => {
    if (item.dataset.boundFileDrag !== "1") {
      item.dataset.boundFileDrag = "1";

      item.addEventListener("dragstart", (event) => {
        FILES_STATE.draggedIndex = Number(item.dataset.fileIndex);
        item.style.opacity = "0.45";
        try {
          event.dataTransfer.effectAllowed = "move";
        } catch (_) {}
      });

      item.addEventListener("dragend", () => {
        item.style.opacity = "";
        item.style.outline = "";
        FILES_STATE.draggedIndex = null;
      });

      item.addEventListener("dragover", (event) => {
        event.preventDefault();
        item.style.outline = "1px dashed rgba(134, 203, 211, 0.35)";
      });

      item.addEventListener("dragleave", () => {
        item.style.outline = "";
      });

      item.addEventListener("drop", async (event) => {
        event.preventDefault();
        item.style.outline = "";

        const toIndex = Number(item.dataset.fileIndex);
        const fromIndex = Number(FILES_STATE.draggedIndex);

        await moveCabinetFile(fromIndex, toIndex);
      });
    }
  });
}

// ------------------------------------------------------------
// 🛡️ GM-ONLY NOTES
// ------------------------------------------------------------
function getGmNotesStorageKey() {
  return getUserScopedKey("gmPrivateNotes");
}

function saveLocalGmNotes(payload) {
  try {
    localStorage.setItem(getGmNotesStorageKey(), JSON.stringify(payload));
  } catch (_) {}
}

function loadLocalGmNotes() {
  try {
    const raw = localStorage.getItem(getGmNotesStorageKey());
    if (!raw) return null;
    return tryParseJson(raw);
  } catch {
    return null;
  }
}

function getGmNotesTextareaValue() {
  const textarea = getEl("gmPrivateNotesTextarea");
  if (!textarea) return GM_NOTES_STATE.text || "";
  return textarea.value ?? "";
}

async function loadGmNotes() {
  if (CABINET_STATE.role !== "gm") {
    GM_NOTES_STATE.loaded = true;
    GM_NOTES_STATE.source = "forbidden";
    GM_NOTES_STATE.text = "";
    GM_NOTES_STATE.raw = "";
    return "";
  }

  let data = await apiGet("/player/notes");
  let source = "api";

  let text = "";

  if (data) {
    text =
      safeText(
        data?.gm_private_notes ??
        data?.gm_private ??
        data?.gm_private_text ??
        data?.gm_internal_notes ??
        data?.private_gm_notes,
        ""
      );
  }

  if (!text) {
    const local = loadLocalGmNotes();
    if (local) {
      text = safeText(local.text ?? local.notes ?? "", "");
      source = "local";
    }
  }

  GM_NOTES_STATE.text = text;
  GM_NOTES_STATE.raw = text;
  GM_NOTES_STATE.loaded = true;
  GM_NOTES_STATE.source = text ? source : source === "api" ? "api" : "empty";

  saveLocalGmNotes({
    text: GM_NOTES_STATE.text,
    updated_at: GM_NOTES_STATE.lastSavedAt,
  });

  return GM_NOTES_STATE.text;
}

async function saveGmNotes() {
  if (CABINET_STATE.role !== "gm") {
    showToast("Недостаточно прав");
    return false;
  }

  const previousText = GM_NOTES_STATE.text || "";
  const nextText = getGmNotesTextareaValue();

  GM_NOTES_STATE.text = nextText;
  GM_NOTES_STATE.raw = nextText;
  GM_NOTES_STATE.isSaving = true;
  renderGmNotes();

  saveLocalGmNotes({
    text: nextText,
    updated_at: new Date().toISOString(),
  });

  try {
    await apiWrite(
      "/player/notes",
      {
        gm_private_notes: nextText,
        gm_private: nextText,
        gm_private_text: nextText,
        gm_internal_notes: nextText,
        private_gm_notes: nextText,
      },
      ["POST", "PUT", "PATCH"]
    );

    GM_NOTES_STATE.source = "api";
  } catch (_) {
    GM_NOTES_STATE.source = "local";
  }

  GM_NOTES_STATE.lastSavedAt = new Date().toISOString();
  GM_NOTES_STATE.isSaving = false;
  renderGmNotes();

  if (previousText !== nextText) {
    emitCabinetHistory({
      scope: "gm",
      type: "gm_private_notes_save",
      action: "gm_private_notes_save",
      title: "Обновлены приватные заметки ГМа",
      message: nextText
        ? `Символов: ${nextText.length}`
        : "Приватные заметки ГМа очищены",
    });
  }

  showToast("GM-only заметки сохранены");
  return true;
}

async function clearGmNotes() {
  if (CABINET_STATE.role !== "gm") {
    showToast("Недостаточно прав");
    return false;
  }

  GM_NOTES_STATE.text = "";
  GM_NOTES_STATE.raw = "";
  saveLocalGmNotes({
    text: "",
    updated_at: new Date().toISOString(),
  });

  try {
    await apiWrite(
      "/player/notes",
      {
        gm_private_notes: "",
        gm_private: "",
        gm_private_text: "",
        gm_internal_notes: "",
        private_gm_notes: "",
      },
      ["POST", "PUT", "PATCH"]
    );

    GM_NOTES_STATE.source = "api";
  } catch (_) {
    GM_NOTES_STATE.source = "local";
  }

  GM_NOTES_STATE.lastSavedAt = new Date().toISOString();
  renderGmNotes();

  emitCabinetHistory({
    scope: "gm",
    type: "gm_private_notes_clear",
    action: "gm_private_notes_clear",
    title: "Очищены приватные заметки ГМа",
    message: "GM-only блок очищен",
  });

  showToast("GM-only заметки очищены");
  return true;
}

function renderGmNotes() {
  const container = getEl("cabinet-gmnotes");
  if (!container) return;

  if (CABINET_STATE.role !== "gm") {
    container.innerHTML = `
      <div class="cabinet-block">
        <h3>Заметки ГМа</h3>
        <p>Недостаточно прав для просмотра.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <section class="cabinet-block cab-panel gm-notes-editor">
      <header class="gm-notes-header">
        <div>
          <h2 class="cab-title" id="gmPrivateNotesHeading">Личные заметки мастера</h2>
          <p class="muted">Видно только мастеру. Черновик сохраняется в браузере.</p>
        </div>
        <span class="notes-ref-status-pill" role="status">${escapeHtml(
          GM_NOTES_STATE.lastSavedAt
            ? `Сохранено ${formatTime(GM_NOTES_STATE.lastSavedAt)}${GM_NOTES_STATE.source === "local" ? " в браузере" : ""}`
            : "Черновик"
        )}</span>
      </header>

      ${renderNoteSearch()}
      <textarea
        id="gmPrivateNotesTextarea"
        aria-labelledby="gmPrivateNotesHeading"
        rows="12"
        placeholder="Планы сцен, секреты и подсказки для себя…"
      >${escapeHtml(GM_NOTES_STATE.text || "")}</textarea>

      <div class="gm-notes-actions cab-actions">
        <button id="saveGmNotesBtn" class="btn btn-primary" ${GM_NOTES_STATE.isSaving ? "disabled" : ""}>
          ${GM_NOTES_STATE.isSaving ? "Сохраняю..." : "Сохранить"}
        </button>

        <button id="reloadGmNotesBtn" class="btn">Обновить</button>
        <button id="clearGmNotesBtn" class="btn btn-danger">Очистить</button>
      </div>
    </section>
  `;

  bindGmNotesActions();
}

function bindGmNotesActions() {
  const textarea = getEl("gmPrivateNotesTextarea");
  const saveBtn = getEl("saveGmNotesBtn");
  const reloadBtn = getEl("reloadGmNotesBtn");
  const clearBtn = getEl("clearGmNotesBtn");

  if (textarea && textarea.dataset.boundGmPrivateInput !== "1") {
    textarea.dataset.boundGmPrivateInput = "1";
    bindNoteSearch(textarea);
    textarea.addEventListener("input", () => {
      GM_NOTES_STATE.text = textarea.value;
      GM_NOTES_STATE.raw = textarea.value;
      const status = textarea.closest("section").querySelector("[role=status]");
      if (status) status.textContent = "Черновик";

      saveLocalGmNotes({
        text: GM_NOTES_STATE.text,
        updated_at: new Date().toISOString(),
      });
    });
  }

  if (saveBtn && saveBtn.dataset.boundGmPrivateSave !== "1") {
    saveBtn.dataset.boundGmPrivateSave = "1";
    saveBtn.addEventListener("click", async () => {
      await saveGmNotes();
    });
  }

  if (reloadBtn && reloadBtn.dataset.boundGmPrivateReload !== "1") {
    reloadBtn.dataset.boundGmPrivateReload = "1";
    reloadBtn.addEventListener("click", async () => {
      await loadGmNotes();
      renderGmNotes();
      showToast("GM-only заметки обновлены");
    });
  }

  if (clearBtn && clearBtn.dataset.boundGmPrivateClear !== "1") {
    clearBtn.dataset.boundGmPrivateClear = "1";
    clearBtn.addEventListener("click", async () => {
      const ok = confirm("Очистить приватные заметки ГМа?");
      if (!ok) return;
      await clearGmNotes();
    });
  }
}

// ------------------------------------------------------------
// 🛡️ MASTER ROOM
// ------------------------------------------------------------
function getMasterRoomStorageKey() {
  return getUserScopedKey("masterRoom");
}

function normalizeMasterRoomVisibility(value) {
  const raw = String(value || "").trim().toLowerCase();
  return ["private", "basic", "sheet", "full"].includes(raw) ? raw : "basic";
}

function normalizeMasterRoomScope(value) {
  const raw = String(value || "").trim().toLowerCase();
  return ["public", "gm_only", "owner_only", "revealed"].includes(raw) ? raw : "owner_only";
}

function normalizeMasterRoomRole(value) {
  const raw = String(value || "").trim().toLowerCase();
  return raw === "gm" ? "gm" : "player";
}

function masterRoomVisibilityLabel(value) {
  const preset = normalizeMasterRoomVisibility(value);
  if (preset === "private") return "owner only";
  if (preset === "sheet") return "sheet";
  if (preset === "full") return "full";
  return "public/basic";
}

function masterRoomScopeLabel(value) {
  const scope = normalizeMasterRoomScope(value);
  if (scope === "public") return "public";
  if (scope === "gm_only") return "GM only";
  if (scope === "revealed") return "revealed";
  return "owner only";
}

function getDefaultMasterRoomVisibilityMatrix(preset = "basic") {
  const normalized = normalizeMasterRoomVisibility(preset);
  if (normalized === "private") {
    return {
      identity: "owner_only",
      combat: "owner_only",
      stats: "owner_only",
      spells: "owner_only",
      inventory: "gm_only",
      equipment: "owner_only",
      notes: "gm_only",
      story: "owner_only",
    };
  }
  if (normalized === "sheet") {
    return {
      identity: "public",
      combat: "public",
      stats: "public",
      spells: "owner_only",
      inventory: "owner_only",
      equipment: "owner_only",
      notes: "gm_only",
      story: "owner_only",
    };
  }
  if (normalized === "full") {
    return {
      identity: "public",
      combat: "public",
      stats: "public",
      spells: "revealed",
      inventory: "revealed",
      equipment: "revealed",
      notes: "owner_only",
      story: "revealed",
    };
  }
  return {
    identity: "public",
    combat: "public",
    stats: "owner_only",
    spells: "owner_only",
    inventory: "gm_only",
    equipment: "owner_only",
    notes: "gm_only",
    story: "owner_only",
  };
}

function normalizeMasterRoomVisibilityMatrix(raw, preset = "basic") {
  const base = getDefaultMasterRoomVisibilityMatrix(preset);
  const source = raw && typeof raw === "object" ? raw : {};
  Object.keys(base).forEach((key) => {
    if (key in source) {
      base[key] = normalizeMasterRoomScope(source[key]);
    }
  });
  return base;
}

function getMasterRoomMemberVisibilityMatrix(member) {
  return normalizeMasterRoomVisibilityMatrix(member?.visibility_matrix, member?.visibility_preset);
}

function getMasterRoomVisibilitySections() {
  return [
    { key: "identity", label: "Identity" },
    { key: "combat", label: "Combat" },
    { key: "stats", label: "Stats" },
    { key: "spells", label: "Spells" },
    { key: "inventory", label: "Inventory" },
    { key: "equipment", label: "Equipment" },
    { key: "story", label: "Story" },
    { key: "notes", label: "Notes" },
  ];
}

function getMasterRoomVisibilityFieldGroups() {
  return [
    {
      key: "identity",
      label: "Профиль",
      fields: [
        { key: "name", label: "Имя" },
        { key: "portrait", label: "Портрет" },
        { key: "class_level_race", label: "Класс / уровень / раса" },
        { key: "background", label: "Предыстория / мировоззрение" },
      ],
    },
    {
      key: "combat",
      label: "Бой",
      fields: [
        { key: "hp", label: "HP" },
        { key: "ac", label: "AC" },
        { key: "initiative", label: "Инициатива" },
        { key: "conditions", label: "Состояния" },
      ],
    },
    {
      key: "stats",
      label: "Характеристики",
      fields: [
        { key: "abilities", label: "Базовые статы" },
        { key: "saves", label: "Спасброски" },
        { key: "skills", label: "Навыки" },
      ],
    },
    {
      key: "spells",
      label: "Заклинания",
      fields: [
        { key: "slots", label: "Ячейки" },
        { key: "prepared", label: "Подготовленные" },
        { key: "known", label: "Известные" },
      ],
    },
    {
      key: "inventory",
      label: "Инвентарь",
      fields: [
        { key: "items", label: "Предметы" },
        { key: "currency", label: "Валюта" },
        { key: "consumables", label: "Расходники" },
      ],
    },
    {
      key: "equipment",
      label: "Экипировка",
      fields: [
        { key: "weapons", label: "Оружие" },
        { key: "armor", label: "Броня" },
        { key: "attunement", label: "Настройка" },
      ],
    },
    {
      key: "story",
      label: "История",
      fields: [
        { key: "personality", label: "Личность" },
        { key: "quests", label: "Квесты" },
        { key: "relationships", label: "Связи" },
      ],
    },
    {
      key: "notes",
      label: "Секреты",
      fields: [
        { key: "gm_notes", label: "GM-заметки" },
        { key: "private_notes", label: "Личные заметки" },
        { key: "secrets", label: "Секреты" },
      ],
    },
  ];
}

function getMasterRoomMemberVisibilityFields(member) {
  const raw =
    member?.visibility_fields && typeof member.visibility_fields === "object"
      ? member.visibility_fields
      : member?.hidden_sections?.visibility_fields && typeof member.hidden_sections.visibility_fields === "object"
        ? member.hidden_sections.visibility_fields
        : {};
  const normalized = {};
  getMasterRoomVisibilityFieldGroups().forEach((group) => {
    const groupSource = raw[group.key] && typeof raw[group.key] === "object" ? raw[group.key] : {};
    normalized[group.key] = {};
    group.fields.forEach((field) => {
      const value = String(groupSource[field.key] || "").trim();
      normalized[group.key][field.key] = value ? normalizeMasterRoomScope(value) : "";
    });
  });
  return normalized;
}

function getMasterRoomFieldScope(member, groupKey, fieldKey) {
  const fields = getMasterRoomMemberVisibilityFields(member);
  const value = fields?.[groupKey]?.[fieldKey];
  if (value) return normalizeMasterRoomScope(value);
  const matrix = getMasterRoomMemberVisibilityMatrix(member);
  return normalizeMasterRoomScope(matrix[groupKey]);
}

function canEditMasterRoomMemberVisibility(member, table = getMasterRoomActiveTable()) {
  if (!member) return false;
  if (canManageMasterRoomTable(table)) return true;
  return String(member.user_id || "") === getCurrentUserId();
}

function countMasterRoomOpenVisibilityFields(member) {
  let open = 0;
  let total = 0;
  getMasterRoomVisibilityFieldGroups().forEach((group) => {
    group.fields.forEach((field) => {
      total += 1;
      const scope = getMasterRoomFieldScope(member, group.key, field.key);
      if (["public", "revealed"].includes(scope)) open += 1;
    });
  });
  return { open, total };
}

function canViewMasterRoomMemberField(member, groupKey, fieldKey, table = getMasterRoomActiveTable()) {
  if (!member) return false;
  if (canManageMasterRoomTable(table)) return true;
  const scope = getMasterRoomFieldScope(member, groupKey, fieldKey);
  if (["public", "revealed"].includes(scope)) return true;
  if (scope === "owner_only") {
    return String(member.user_id || "") === getCurrentUserId();
  }
  return false;
}

function renderMasterRoomLockedField(label, note = "Скрыто настройками видимости LSS.") {
  return `
    <div class="stat-box master-room-locked-field">
      <div class="muted">${escapeHtml(label)}</div>
      <div class="master-room-locked-field-copy">${escapeHtml(note)}</div>
    </div>
  `;
}

function resolveMasterRoomCharacterName(member, fallback = "") {
  const manual = String(member?.selected_character_name || "").trim();
  const lssName = String(member?.selected_character_lss_name || "").trim();
  const fallbackName = String(fallback || "").trim();
  return {
    value: manual || fallbackName || lssName || "Персонаж",
    source: manual ? "manual" : fallbackName ? "linked" : lssName ? "lss" : "fallback",
  };
}

function getMasterRoomEntityKindLabel(kind) {
  const normalized = String(kind || "").trim().toLowerCase();
  if (normalized === "enemy") return "Враг";
  if (normalized === "npc") return "NPC";
  if (normalized === "ally") return "Союзник";
  if (normalized === "gm") return "GM";
  return "Игрок";
}

function getMasterRoomCombatStatusMeta(status) {
  const raw = String(status || "ready").trim().toLowerCase();
  if (["dead", "killed"].includes(raw)) return { label: "Мёртв", className: "status-dead" };
  if (["down", "unconscious", "dying"].includes(raw)) return { label: "Без сознания", className: "status-down" };
  if (["hidden", "stealthed"].includes(raw)) return { label: "Скрыт", className: "status-hidden" };
  if (["hostile"].includes(raw)) return { label: "Hostile", className: "status-hostile" };
  return { label: raw || "Ready", className: "status-ready" };
}

function getMasterRoomCombatLogTone(entry) {
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (["damage", "attack"].includes(type)) return "combat";
  if (type === "heal") return "heal";
  if (type === "effect") return "effect";
  if (["save", "roll"].includes(type)) return "dice";
  if (["turn", "round", "sync", "spawn"].includes(type)) return "system";
  return "note";
}

function getMasterRoomCombatLogFilterBucket(entry) {
  const tone = getMasterRoomCombatLogTone(entry);
  if (tone === "dice") return "dice";
  if (tone === "effect") return "effect";
  if (tone === "system" || tone === "note") return "system";
  return "combat";
}

function isMasterRoomCombatLogEntryVisible(entry, filter = "all", hideSecondary = false) {
  const bucket = getMasterRoomCombatLogFilterBucket(entry);
  if (hideSecondary && ["system", "note"].includes(bucket)) {
    return filter === "system" ? false : filter === "all" ? false : bucket === filter;
  }
  if (filter === "all") return true;
  return bucket === filter;
}

function getMasterRoomCombatLogAvatarMarkup(entry, combat) {
  const actorEntryId = String(entry?.entry_id || "").trim();
  const actorName = String(entry?.actor_name || "Система").trim();
  const sourceEntry = safeArray(combat?.entries).find((item) => String(item.entry_id || "") === actorEntryId);
  if (sourceEntry?.portrait_url) {
    return `<img src="${escapeHtml(sourceEntry.portrait_url)}" alt="${escapeHtml(actorName)}" class="master-room-combat-log-avatar-img">`;
  }
  return `<span class="master-room-combat-log-avatar-fallback">${escapeHtml((actorName || "?").slice(0, 1).toUpperCase())}</span>`;
}

function getMasterRoomCombatEntryPortraitMarkup(entry, nameFallback = "?", className = "master-room-combatant-portrait") {
  const name = String(entry?.name || nameFallback || "?").trim();
  if (entry?.portrait_url) {
    return `<img src="${escapeHtml(entry.portrait_url)}" alt="${escapeHtml(name)}" class="${escapeHtml(className)}-img">`;
  }
  return `<span class="${escapeHtml(className)}-fallback">${escapeHtml((name || "?").slice(0, 1).toUpperCase())}</span>`;
}

function getMasterRoomCombatLogTargetMarkup(entry, combat) {
  const targetId = String(entry?.target_entry_id || "").trim();
  const targetName = String(entry?.target_name || "Сцена").trim();
  const targetEntry = safeArray(combat?.entries).find((item) => String(item.entry_id || "") === targetId);
  if (!targetEntry) {
    return `<span class="master-room-combat-log-target-portrait-fallback">◇</span>`;
  }
  return getMasterRoomCombatEntryPortraitMarkup(targetEntry, targetName, "master-room-combat-log-target-portrait");
}

function getMasterRoomCombatEventIcon(entry) {
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (type === "attack") return "⚔";
  if (type === "damage") return "◆";
  if (type === "heal") return "+";
  if (type === "save") return "🛡";
  if (type === "effect") return "✦";
  if (type === "roll") return "◈";
  if (type === "turn") return "↻";
  if (type === "round") return "∞";
  return "◇";
}

function getMasterRoomCombatLogHeadline(entry) {
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (type === "turn") return entry?.text || `Ход: ${entry?.actor_name || "Участник"}`;
  if (type === "round") return entry?.text || `Раунд ${entry?.round || 1}`;
  if (type === "save") return entry?.text || `${entry?.actor_name || "Участник"} делает спасбросок`;
  if (type === "attack") return entry?.text || `${entry?.actor_name || "Участник"} атакует ${entry?.target_name || "цель"}`;
  if (type === "damage") return entry?.text || `${entry?.target_name || entry?.actor_name || "Цель"} получает урон`;
  if (type === "heal") return entry?.text || `${entry?.actor_name || "Участник"} лечит ${entry?.target_name || "цель"}`;
  if (type === "effect") return entry?.text || `${entry?.target_name || entry?.actor_name || "Цель"} получает эффект`;
  if (type === "roll") return entry?.text || `${entry?.actor_name || "Участник"} бросает ${entry?.dice || "куб"}`;
  return entry?.text || entry?.reason || "Системное событие";
}

function getMasterRoomCombatLogVerb(entry) {
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (type === "attack") return "атака";
  if (type === "damage") return "урон";
  if (type === "heal") return "лечение";
  if (type === "save") return "спасбросок";
  if (type === "effect") return "эффект";
  if (type === "roll") return "бросок";
  if (type === "turn") return "ход";
  if (type === "round") return "раунд";
  return "событие";
}

function getMasterRoomCombatOutcomeLabel(entry) {
  const outcome = String(entry?.outcome || "").trim();
  if (outcome) return outcome;
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (type === "heal" && Number(entry?.damage || 0) > 0) return `Исцелено ${entry.damage}`;
  if ((type === "damage" || type === "effect") && Number(entry?.damage || 0) > 0) {
    return `${entry.damage}${entry?.damage_type ? ` ${entry.damage_type}` : ""}`;
  }
  if (type === "save" && Number.isFinite(Number(entry?.roll_total))) return String(entry.roll_total);
  if ((type === "attack" || type === "roll") && Number.isFinite(Number(entry?.roll_total))) return String(entry.roll_total);
  return "";
}

function getMasterRoomCombatOutcomeClass(entry) {
  const text = String(getMasterRoomCombatOutcomeLabel(entry) || "").trim().toLowerCase();
  if (!text) return "";
  if (["попадание", "успех", "исцелено"].some((token) => text.includes(token))) return "success";
  if (["промах", "провал"].some((token) => text.includes(token))) return "failure";
  if (["урон", "огонь", "яд", "молни"].some((token) => text.includes(token))) return "danger";
  return "neutral";
}

function getMasterRoomMemberPortrait(member) {
  const sheet = member?.character_sheet && typeof member.character_sheet === "object" ? member.character_sheet : {};
  return String(sheet?.portrait_url || "").trim();
}

function renderMasterRoomHeroRoster(table) {
  const members = safeArray(table?.members).slice(0, 8);
  if (!members.length) {
    return `<div class="master-room-hero-roster-empty">Участники появятся после создания и приглашения в стол.</div>`;
  }

  return members.map((member) => {
    const portrait = getMasterRoomMemberPortrait(member);
    const resolved = resolveMasterRoomCharacterName(member, member?.display_name || member?.nickname || "Персонаж");
    const roleLabel = member?.role_in_table === "gm" ? "GM" : "Player";
    return `
      <div class="master-room-hero-roster-card">
        <div class="master-room-hero-roster-avatar">
          ${
            portrait
              ? `<img src="${escapeHtml(portrait)}" alt="${escapeHtml(resolved.value)}" class="master-room-hero-roster-avatar-img">`
              : `<span class="master-room-hero-roster-avatar-fallback">${escapeHtml((resolved.value || "?").slice(0, 1).toUpperCase())}</span>`
          }
        </div>
        <div class="master-room-hero-roster-copy">
          <strong>${escapeHtml(resolved.value)}</strong>
          <small>${escapeHtml(member?.nickname || member?.email || "Игрок")} • ${escapeHtml(roleLabel)}</small>
        </div>
      </div>
    `;
  }).join("");
}

function renderMasterRoomHeroSummary(table) {
  const members = safeArray(table?.members);
  const onlineCount = members.filter((member) => String(member?.status || "").trim().toLowerCase() !== "offline").length;
  const tradersCount = safeArray(table?.trader_accesses).length;
  const grantsCount = safeArray(table?.grants).length;

  return `
    <div class="master-room-hero-summary">
      <div class="master-room-hero-summary-card">
        <span>Игроков</span>
        <strong>${escapeHtml(String(members.filter((member) => member.role_in_table !== "gm").length))}</strong>
      </div>
      <div class="master-room-hero-summary-card">
        <span>Персонажей</span>
        <strong>${escapeHtml(String(members.length))}</strong>
      </div>
      <div class="master-room-hero-summary-card master-room-hero-summary-card-accent">
        <span>Онлайн</span>
        <strong>${escapeHtml(String(onlineCount))}/${escapeHtml(String(members.length || 0))}</strong>
      </div>
      <div class="master-room-hero-summary-card">
        <span>Торговцы</span>
        <strong>${escapeHtml(String(tradersCount))}</strong>
      </div>
      <div class="master-room-hero-summary-card">
        <span>Выдачи</span>
        <strong>${escapeHtml(String(grantsCount))}</strong>
      </div>
    </div>
  `;
}

function renderMasterRoomHeroQuickActions(canManageActive) {
  return `
    <div class="master-room-hero-quick-actions">
      <div class="master-room-hero-quick-action">
        <span>🕯️</span>
        <strong>${canManageActive ? "Инициатива" : "Сцена"}</strong>
        <small>${canManageActive ? "Очередь и старт боя" : "Текущий ритм стола"}</small>
      </div>
      <div class="master-room-hero-quick-action">
        <span>📖</span>
        <strong>${canManageActive ? "Сессия" : "Журнал"}</strong>
        <small>${canManageActive ? "События и статус" : "Последние события"}</small>
      </div>
      <div class="master-room-hero-quick-action">
        <span>🪶</span>
        <strong>${canManageActive ? "Ноты" : "Персонаж"}</strong>
        <small>${canManageActive ? "Секреты и заметки" : "Привязка из LSS"}</small>
      </div>
      <div class="master-room-hero-quick-action">
        <span>👥</span>
        <strong>${canManageActive ? "Персоны" : "Party"}</strong>
        <small>${canManageActive ? "Состав и доступы" : "Состав группы"}</small>
      </div>
    </div>
  `;
}

function renderMasterRoomVisibilityBoard(table, canManage) {
  if (!table) return "";

  const sections = getMasterRoomVisibilitySections();
  const members = safeArray(table.members);
  const currentMembership = getMasterRoomCurrentMembership(table);
  const visibleMembers = canManage ? members : (currentMembership ? [currentMembership] : []);
  const scopeCounts = {
    public: 0,
    revealed: 0,
    owner_only: 0,
    gm_only: 0,
  };

  visibleMembers.forEach((member) => {
    const matrix = getMasterRoomMemberVisibilityMatrix(member);
    sections.forEach((section) => {
      const scope = normalizeMasterRoomScope(matrix[section.key]);
      scopeCounts[scope] = (scopeCounts[scope] || 0) + 1;
    });
  });

  const playerVisibleCount = (scopeCounts.public || 0) + (scopeCounts.revealed || 0);
  const hiddenCount = (scopeCounts.owner_only || 0) + (scopeCounts.gm_only || 0);
  const currentMatrix = currentMembership ? getMasterRoomMemberVisibilityMatrix(currentMembership) : null;
  const currentOpenSections = currentMatrix
    ? sections.filter((section) => ["public", "revealed"].includes(normalizeMasterRoomScope(currentMatrix[section.key])))
    : [];

  return `
    <div class="cabinet-block master-room-visibility-board">
      <div class="master-room-panel-kicker">Слой видимости</div>
      <div class="master-room-visibility-board-grid">
        <div class="master-room-visibility-board-copy">
          <h4 class="master-room-section-title">${canManage ? "GM видит весь стол" : "Твой открытый слой стола"}</h4>
          <div class="muted master-room-command-copy">
            ${canManage
              ? "Игрокам показывается только раскрытая мастером информация. Секреты, заметки и закрытые разделы остаются в GM-слое."
              : "Ты видишь только раскрытые разделы своего персонажа, партии, боя и сцены."}
          </div>
        </div>
        <div class="master-room-visibility-meter master-room-visibility-meter-gm">
          <span>${canManage ? "GM layer" : "Table layer"}</span>
          <strong>${canManage ? "full" : escapeHtml(masterRoomVisibilityLabel(currentMembership?.visibility_preset || "basic"))}</strong>
        </div>
        <div class="master-room-visibility-meter">
          <span>${canManage ? "Открыто игрокам" : "Открыто тебе"}</span>
          <strong>${escapeHtml(String(canManage ? playerVisibleCount : currentOpenSections.length))}</strong>
        </div>
        <div class="master-room-visibility-meter master-room-visibility-meter-locked">
          <span>${canManage ? "Скрыто / личное" : "Закрыто мастером"}</span>
          <strong>${escapeHtml(String(canManage ? hiddenCount : Math.max(0, sections.length - currentOpenSections.length)))}</strong>
        </div>
      </div>
      <div class="master-room-visibility-chip-row">
        ${
          (canManage ? sections : currentOpenSections).slice(0, 8).map((section) => {
            const scope = currentMatrix ? normalizeMasterRoomScope(currentMatrix[section.key]) : "";
            return `<span class="master-room-visibility-chip">${escapeHtml(section.label)}${scope ? `: ${escapeHtml(masterRoomScopeLabel(scope))}` : ""}</span>`;
          }).join("")
        }
      </div>
    </div>
  `;
}

function renderMasterRoomTableSurface(table, canManage) {
  if (!table) return "";

  const members = safeArray(table.members);
  const currentMembership = getMasterRoomCurrentMembership(table);
  const visibleMembers = canManage ? members : (currentMembership ? [currentMembership, ...members.filter((member) => String(member.id || "") !== String(currentMembership.id || ""))] : members);
  const onlineCount = members.filter((member) => String(member?.status || "").trim().toLowerCase() !== "offline").length;
  const combat = normalizeMasterRoomCombat(table.combat);
  const openTraderCount = safeArray(table.trader_accesses).length;
  const grantCount = safeArray(table.grants).length;

  return `
    <section class="cabinet-block master-room-table-surface">
      <div class="master-room-table-surface-head">
        <div>
          <div class="master-room-panel-kicker">Virtual tabletop</div>
          <h3 class="master-room-table-surface-title">${escapeHtml(table.title || "Стол")}</h3>
          <div class="muted master-room-command-copy">
            ${canManage
              ? "GM-слой: сцена, партия, доступы, выдачи и бой в одном рабочем столе."
              : "Открытый слой стола: партия, твой LSS-персонаж, сцена и доступный бой."}
          </div>
        </div>
        <div class="master-room-table-surface-status">
          <span class="meta-item">онлайн ${escapeHtml(String(onlineCount))}/${escapeHtml(String(members.length))}</span>
          <span class="meta-item">${combat.active ? `бой R${escapeHtml(String(combat.round || 1))}` : "сцена"}</span>
          <span class="meta-item">${canManage ? "GM" : "player view"}</span>
        </div>
      </div>

      <div class="master-room-table-surface-body">
        <div class="master-room-map-board">
          <div class="master-room-map-board-frame">
            <div class="master-room-map-board-title">Сцена стола</div>
            <div class="master-room-map-token-ring">
              ${visibleMembers.slice(0, 8).map((member, index) => {
                const name = resolveMasterRoomCharacterName(member, member.display_name || member.nickname || member.email || "Игрок").value;
                const portrait = getMasterRoomMemberPortrait(member);
                const matrix = getMasterRoomMemberVisibilityMatrix(member);
                const openFields = getMasterRoomVisibilitySections().filter((section) => ["public", "revealed"].includes(normalizeMasterRoomScope(matrix[section.key]))).length;
                const isCurrent = currentMembership && String(currentMembership.id || "") === String(member.id || "");
                return `
                  <button class="master-room-map-token ${isCurrent ? "master-room-map-token-current" : ""}" type="button" data-master-room-open-sheet="${escapeHtml(member.id)}" style="--token-index:${index};">
                    <span class="master-room-map-token-avatar">
                      ${portrait
                        ? `<img src="${escapeHtml(portrait)}" alt="${escapeHtml(name)}">`
                        : `<span>${escapeHtml((name || "?").slice(0, 1).toUpperCase())}</span>`}
                    </span>
                    <span class="master-room-map-token-copy">
                      <strong>${escapeHtml(name)}</strong>
                      <small>${escapeHtml(canManage ? `${openFields}/8 открыто` : masterRoomVisibilityLabel(member.visibility_preset))}</small>
                    </span>
                  </button>
                `;
              }).join("") || `<div class="master-room-map-empty">За столом пока нет фишек игроков.</div>`}
            </div>
          </div>
        </div>

        <div class="master-room-table-tools">
          <div class="master-room-table-tool">
            <span>LSS</span>
            <strong>${escapeHtml(currentMembership?.selected_character_name || getCurrentLssCharacterName() || "не выбран")}</strong>
            <div class="master-room-table-tool-actions">
              <button class="btn btn-secondary master-room-mini-action-btn" type="button" data-master-room-open-lss="1">Открыть LSS</button>
              ${currentMembership ? `<button class="btn btn-secondary master-room-mini-action-btn" type="button" data-master-room-open-sheet="${escapeHtml(currentMembership.id)}">Видимость</button>` : ""}
            </div>
          </div>
          <div class="master-room-table-tool">
            <span>Торговцы</span>
            <strong>${escapeHtml(String(openTraderCount))}</strong>
          </div>
          <div class="master-room-table-tool">
            <span>Выдачи</span>
            <strong>${escapeHtml(String(grantCount))}</strong>
          </div>
          <div class="master-room-table-tool">
            <span>Кубы</span>
            <strong>${escapeHtml(MASTER_ROOM_STATE.combatDiceType || "d20")}</strong>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderMasterRoomSidebarPreview(table) {
  if (!table) {
    return `
      <div class="master-room-sidebar-preview-empty">
        После добавления стола здесь появятся состав, состояние сессии и права управления.
      </div>
    `;
  }

  const members = safeArray(table.members);
  const onlineCount = members.filter((member) => String(member?.status || "").trim().toLowerCase() !== "offline").length;
  const averageLevel = Math.max(1, Math.round(
    members.reduce((sum, member) => sum + Number(member?.character_sheet?.level || 0), 0) / Math.max(1, members.length)
  ));

  return `
    <div class="master-room-sidebar-preview-card">
      <div class="master-room-sidebar-preview-art"></div>
      <div class="master-room-sidebar-preview-title">${escapeHtml(table.title)}</div>
      <div class="master-room-sidebar-preview-meta">
        <span>Система: <strong>D&D 5e</strong></span>
        <span>Уровень: <strong>${escapeHtml(String(averageLevel))}</strong></span>
        <span>Доступ: <strong>По приглашению</strong></span>
        <span>Онлайн: <strong>${escapeHtml(String(onlineCount))}/${escapeHtml(String(members.length))}</strong></span>
      </div>
    </div>
  `;
}

function renderMasterRoomSidebarPlayers(table) {
  const members = safeArray(table?.members);
  if (!members.length) {
    return `<div class="master-room-sidebar-player-empty">Подключённые игроки появятся после создания стола.</div>`;
  }

  return members.map((member) => {
    const portrait = getMasterRoomMemberPortrait(member);
    const name = resolveMasterRoomCharacterName(member, member?.display_name || member?.nickname || "Игрок").value;
    const status = String(member?.status || "").trim().toLowerCase() === "offline" ? "Отошёл" : "Онлайн";
    const statusClass = status === "Онлайн" ? "online" : "away";
    return `
      <div class="master-room-sidebar-player">
        <div class="master-room-sidebar-player-avatar">
          ${
            portrait
              ? `<img src="${escapeHtml(portrait)}" alt="${escapeHtml(name)}" class="master-room-sidebar-player-avatar-img">`
              : `<span class="master-room-sidebar-player-avatar-fallback">${escapeHtml((name || "?").slice(0, 1).toUpperCase())}</span>`
          }
        </div>
        <div class="master-room-sidebar-player-copy">
          <strong>${escapeHtml(name)}</strong>
          <small>${escapeHtml(member?.role_in_table === "gm" ? "GM" : "Игрок")}</small>
        </div>
        <span class="master-room-sidebar-player-status master-room-sidebar-player-status-${statusClass}">${status}</span>
      </div>
    `;
  }).join("");
}

function renderMasterRoomUtilityBar(table, canManage, battleFocus, globalGmMode) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  const activeMode = normalizeMasterRoomStageMode(MASTER_ROOM_STATE.stageMode, canManage);
  const modeLabel = getMasterRoomStageModes(canManage).find((mode) => mode.key === activeMode)?.label || "Стол";
  const roleLabel = canManage || globalGmMode ? "GM layer" : "Player layer";
  const canCreateTable = Boolean(canManage || globalGmMode);
  const nonBattleActions = table
    ? `
      <button class="btn ${activeMode === "table" ? "active" : ""}" type="button" data-master-room-stage-mode="table">Стол</button>
      <button class="btn ${activeMode === "party" ? "active" : ""}" type="button" data-master-room-stage-mode="party">Партия</button>
      <button class="btn ${activeMode === "lss" ? "active" : ""}" type="button" data-master-room-stage-mode="lss">LSS</button>
      <button class="btn ${activeMode === "combat" ? "active" : ""}" type="button" data-master-room-stage-mode="combat">Бой</button>
      <button class="btn ${activeMode === "journal" ? "active" : ""}" type="button" data-master-room-stage-mode="journal">Журнал</button>
      ${canCreateTable && !MASTER_ROOM_STATE.createOpen ? `<button class="btn btn-primary" type="button" data-master-room-open-create="1">Новый</button>` : ""}
      <button class="btn" type="button" data-master-room-reload-inline="1">Обновить</button>
      <button class="btn" type="button" data-master-room-switch-tab="myaccount">Кабинет</button>
    `
    : `
      ${canCreateTable && !MASTER_ROOM_STATE.createOpen ? `<button class="btn btn-primary" type="button" data-master-room-open-create="1">Новый</button>` : ""}
      <button class="btn" type="button" data-master-room-reload-inline="1">Обновить</button>
      <button class="btn" type="button" data-master-room-switch-tab="myaccount">Кабинет</button>
    `;

  return `
    <div class="cabinet-block master-room-anchor-bar" data-cabinet-anchor="top">
      <div class="master-room-anchor-copy">
        <div class="master-room-panel-kicker">${battleFocus ? "Battle tabletop" : "Virtual tabletop"}</div>
        <strong>${escapeHtml(table?.title || "Master Room")}</strong>
        <span>${escapeHtml(battleFocus ? `Раунд ${combat.round || 1}` : modeLabel)} • ${escapeHtml(roleLabel)}</span>
      </div>
      <div class="master-room-anchor-actions">
        <button class="btn master-room-anchor-icon" type="button" data-master-room-scroll-anchor="top" title="Наверх" aria-label="Наверх">↑</button>
        ${battleFocus ? `
          <button class="btn" type="button" data-master-room-scroll-anchor="battle">Бой</button>
          <button class="btn" type="button" data-master-room-scroll-anchor="scene">Контекст</button>
          <button class="btn" type="button" data-master-room-scroll-anchor="journal">Журнал</button>
          <button class="btn" type="button" data-master-room-switch-tab="myaccount">Аккаунт</button>
        ` : `
          ${nonBattleActions}
        `}
      </div>
    </div>
  `;
}

function renderMasterRoomFloatingNav(battleFocus) {
  return "";
}

function renderMasterRoomCollapsedRail(table, canManage) {
  const membersCount = safeArray(table?.members).length;
  return `
    <div class="cabinet-block master-room-sidebar-panel master-room-rail-mini">
      <button class="btn master-room-rail-toggle-btn" type="button" data-master-room-toggle-ui="rail" title="Развернуть шторку" aria-label="Развернуть шторку">☰</button>
      <div class="master-room-rail-mini-mark">MR</div>
      <button class="btn master-room-anchor-icon" type="button" data-master-room-scroll-anchor="scene" title="Сцена" aria-label="Сцена">⌂</button>
      <button class="btn master-room-anchor-icon" type="button" data-master-room-scroll-anchor="modes" title="Режимы" aria-label="Режимы">☷</button>
      <button class="btn master-room-anchor-icon" type="button" data-master-room-scroll-anchor="journal" title="Журнал" aria-label="Журнал">≡</button>
      <div class="master-room-rail-mini-count" title="Столы">${escapeHtml(String(MASTER_ROOM_STATE.tables.length))}</div>
      <div class="master-room-rail-mini-count" title="Игроки">${escapeHtml(String(membersCount))}</div>
      <div class="master-room-rail-mini-role">${escapeHtml(canManage ? "GM" : "P")}</div>
    </div>
  `;
}

function getMasterRoomStageModes(canManage) {
  const modes = [
    { key: "table", label: "Стол", note: "сцена" },
    { key: "party", label: "Партия", note: "фишки" },
    { key: "lss", label: "LSS", note: "персонаж" },
    { key: "combat", label: "Бой", note: "инициатива" },
    { key: "journal", label: "Журнал", note: "события" },
  ];

  if (!canManage) return modes;

  return [
    modes[0],
    modes[1],
    modes[2],
    { key: "settings", label: "GM control", note: "стол" },
    { key: "access", label: "Торговцы", note: "доступ" },
    { key: "grants", label: "Выдача", note: "предметы" },
    modes[3],
    modes[4],
  ];
}

function normalizeMasterRoomStageMode(value, canManage) {
  const key = String(value || "table").trim().toLowerCase();
  const modes = getMasterRoomStageModes(canManage).map((mode) => mode.key);
  return modes.includes(key) ? key : "table";
}

function renderMasterRoomStageTabs(canManage) {
  const activeMode = normalizeMasterRoomStageMode(MASTER_ROOM_STATE.stageMode, canManage);
  return `
    <div class="master-room-stage-tabs" data-cabinet-anchor="modes">
      ${getMasterRoomStageModes(canManage).map((mode) => `
        <button
          class="btn ${activeMode === mode.key ? "active" : ""}"
          type="button"
          data-master-room-stage-mode="${escapeHtml(mode.key)}"
        >
          <span>${escapeHtml(mode.label)}</span>
          <small>${escapeHtml(mode.note)}</small>
        </button>
      `).join("")}
    </div>
  `;
}

function getMasterRoomJournalIcon(entry) {
  const type = String(entry?.event_type || entry?.type || "note").trim().toLowerCase();
  if (type === "attack" || type === "damage") return "⚔️";
  if (type === "heal") return "✨";
  if (type === "effect") return "🪄";
  if (type === "turn" || type === "round") return "🕯️";
  if (type === "roll" || type === "save") return "🎲";
  return "📜";
}

function renderMasterRoomEventJournal(table) {
  const entries = safeArray(table?.combat?.log).slice(-7).reverse();
  if (!entries.length) {
    return `
      <div class="master-room-event-journal-empty">
        Журнал пока пуст. Начни бой, добавь событие или бросок, чтобы здесь появился ритм сессии.
      </div>
    `;
  }

  return entries.map((entry) => `
    <div class="master-room-event-journal-entry">
      <div class="master-room-event-journal-icon">${getMasterRoomJournalIcon(entry)}</div>
      <div class="master-room-event-journal-copy">
        <strong>${escapeHtml(getMasterRoomCombatLogHeadline(entry))}</strong>
        <small>${escapeHtml(String(entry?.reason || entry?.text || "").trim() || "Событие журнала")}</small>
      </div>
      <div class="master-room-event-journal-time">${escapeHtml(formatTime(entry?.created_at || entry?.at || new Date().toISOString()))}</div>
    </div>
  `).join("");
}

function renderMasterRoomLiveOverview(table, canManage, options = {}) {
  if (!table) return "";

  const compact = Boolean(options.compact);
  const sceneCollapsed = Boolean(MASTER_ROOM_STATE.sceneCollapsed);
  const journalCollapsed = Boolean(MASTER_ROOM_STATE.journalCollapsed);
  const sceneContent = sceneCollapsed
    ? `
      <div class="cabinet-block master-room-collapsed-block">
        <div>
          <div class="master-room-panel-kicker">Scene hidden</div>
          <strong>Сцена стола скрыта</strong>
          <span>Фишки, видимость и поверхность стола остаются в данных, но не занимают экран.</span>
        </div>
        <button class="btn" type="button" data-master-room-toggle-ui="scene">Показать сцену</button>
      </div>
    `
    : `
      ${renderMasterRoomTableSurface(table, canManage)}
    `;

  return `
    <div class="master-room-live-grid ${compact ? "master-room-live-grid-compact" : ""}" data-cabinet-anchor="scene">
      <div class="master-room-live-primary">
        ${sceneContent}
      </div>
      <aside class="cabinet-block master-room-event-journal-panel ${journalCollapsed ? "master-room-event-journal-panel-collapsed" : ""}" data-cabinet-anchor="journal">
        ${journalCollapsed ? `
          <div>
            <div class="master-room-panel-kicker">Journal hidden</div>
            <h4 class="master-room-section-title">Журнал скрыт</h4>
            <div class="muted master-room-command-copy">События не удаляются, только убраны с первого экрана.</div>
          </div>
          <button class="btn master-room-event-journal-btn" type="button" data-master-room-toggle-ui="journal">Показать журнал</button>
        ` : `
          <div class="master-room-panel-kicker">Журнал событий</div>
          <div class="master-room-event-journal-head">
            <div>
              <h4 class="master-room-section-title">Последние события</h4>
              <div class="muted master-room-command-copy">Ключевые действия стола, боя и подключений.</div>
            </div>
          </div>
          <div class="master-room-event-journal-list">
            ${renderMasterRoomEventJournal(table)}
          </div>
          <button class="btn master-room-event-journal-btn" type="button" data-master-room-scroll-context="journal">Открыть полный журнал</button>
        `}
      </aside>
    </div>
  `;
}

function renderMasterRoomBattleBar(table, canManage, globalGmMode) {
  if (!table) return "";

  const combat = normalizeMasterRoomCombat(table.combat);
  const members = safeArray(table.members);
  const currentTurn = combat.entries[combat.turn_index] || null;
  const roleLabel = canManage || globalGmMode ? "GM" : "Player";

  return `
    <div class="cabinet-block master-room-battle-bar">
      <div class="master-room-battle-bar-copy">
        <div class="master-room-panel-kicker">Боевой режим</div>
        <h3 class="master-room-battle-bar-title">${escapeHtml(table.title || "Сцена стола")}</h3>
        <div class="master-room-battle-bar-meta">
          <span class="meta-item">${escapeHtml(roleLabel)}</span>
          <span class="meta-item">Раунд ${escapeHtml(String(combat.round || 1))}</span>
          <span class="meta-item">Ход: ${escapeHtml(currentTurn?.name || "не выбран")}</span>
          <span class="meta-item">Позиции: ${escapeHtml(String(combat.entries.length))}</span>
          <span class="meta-item">За столом: ${escapeHtml(String(members.length))}</span>
        </div>
      </div>
      <div class="cart-buttons master-room-battle-bar-actions">
        <button class="btn btn-secondary" type="button" data-master-room-scroll-context="table">Сцена / видимость</button>
        <button class="btn btn-secondary" type="button" data-master-room-open-lss="1">LSS</button>
        <button class="btn btn-secondary" type="button" data-master-room-switch-tab="myaccount">Мой аккаунт</button>
        <button class="btn btn-primary" type="button" data-master-room-reload-inline="1">Обновить</button>
      </div>
    </div>
  `;
}

function renderMasterRoomCommandStrip(table, canManage) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  const membersCount = safeArray(table?.members).length;
  const traderCount = safeArray(table?.trader_accesses).length;
  const grantsCount = safeArray(table?.grants).length;
  const combatantsCount = safeArray(combat.entries).length;
  const actionModes = canManage
    ? [
        ["settings", "Настроить стол", "token / доступ"],
        ["party", "Партия", `${membersCount} за столом`],
        ["access", "Торговцы", `${traderCount} открыто`],
        ["grants", "Выдача", `${grantsCount} записей`],
        ["combat", combat.active ? "Продолжить бой" : "Собрать бой", `${combatantsCount} позиций`],
      ]
    : [
        ["party", "Партия", `${membersCount} за столом`],
        ["lss", "Мой LSS", getCurrentLssCharacterName() || "персонаж"],
        ["combat", combat.active ? "Бой" : "Подготовка", `${combatantsCount} позиций`],
        ["journal", "Журнал", `${safeArray(combat.log).length} событий`],
      ];

  return `
    <div class="cabinet-block master-room-stage-panel master-room-command-panel master-room-command-strip">
      <div class="flex-between master-room-section-head">
        <div>
          <div class="master-room-panel-kicker">${canManage ? "GM quick command" : "Player table layer"}</div>
          <h4 class="master-room-section-title">${escapeHtml(table?.title || "Стол")}</h4>
          <div class="muted master-room-command-copy">
            Первый экран держит сцену, видимость и фишки; глубокие настройки вынесены в режимы ниже.
          </div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <span class="meta-item">${escapeHtml(canManage ? "GM" : "Player")}</span>
          <span class="meta-item">${escapeHtml(table?.trader_access_mode === "restricted" ? "restricted traders" : "open traders")}</span>
          <span class="meta-item">R${escapeHtml(String(combat.round || 1))}</span>
        </div>
      </div>
      <div class="master-room-command-strip-grid">
        ${actionModes.map(([mode, title, note]) => `
          <button class="btn master-room-command-strip-btn" type="button" data-master-room-stage-mode="${escapeHtml(mode)}">
            <strong>${escapeHtml(title)}</strong>
            <span>${escapeHtml(note)}</span>
          </button>
        `).join("")}
      </div>
    </div>
  `;
}

function renderMasterRoomCommandPanel(table, canManage) {
  if (!table) return "";
  const tableDraft = getMasterRoomTableDraft(table);

  if (!canManage) {
    return `
      <div class="cabinet-block master-room-stage-panel master-room-command-panel">
        <div class="master-room-panel-kicker">Player table layer</div>
        <div class="flex-between master-room-section-head">
          <div>
            <h3 class="master-room-command-title">${escapeHtml(table.title)}</h3>
            <div class="muted master-room-command-copy">Token: <strong>${escapeHtml(table.token)}</strong> • открытый слой стола</div>
          </div>
          <div class="trader-meta cabinet-header-meta">
            <span class="meta-item">Участников: ${safeArray(table.members).length}</span>
            <span class="meta-item">Твой персонаж: ${escapeHtml(getMasterRoomCurrentMembership(table)?.selected_character_name || getCurrentLssCharacterName() || "не выбран")}</span>
          </div>
        </div>
        <div class="muted">GM-слой скрыт. Здесь доступны только раскрытые мастером данные партии, персонажа, сцены и боя.</div>
      </div>
    `;
  }

  return `
    <div class="cabinet-block master-room-stage-panel master-room-command-panel">
      <div class="master-room-panel-kicker">GM table layer</div>
      <div class="flex-between master-room-section-head">
        <div>
          <h3 class="master-room-command-title">${escapeHtml(table.title)}</h3>
          <div class="muted master-room-command-copy">Token: <strong>${escapeHtml(table.token)}</strong> • источник: ${escapeHtml(MASTER_ROOM_STATE.source)}</div>
          <div class="master-room-command-lead">Виртуальная карта стола: партия, видимость разделов, доступы, выдачи, заметки мастера и живая сцена.</div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <span class="meta-item">Участников: ${safeArray(table.members).length}</span>
          <span class="meta-item">LSS ГМа: ${escapeHtml(getCurrentLssCharacterName() || "не выбран")}</span>
        </div>
      </div>
      <div class="master-room-command-overview">
        <div class="master-room-command-overview-card">
          <span>Статус</span>
          <strong>${escapeHtml(table.status || "active")}</strong>
        </div>
        <div class="master-room-command-overview-card">
          <span>Участники</span>
          <strong>${escapeHtml(String(safeArray(table.members).length))}</strong>
        </div>
        <div class="master-room-command-overview-card master-room-command-overview-card-accent">
          <span>Торговцы</span>
          <strong>${escapeHtml(String(safeArray(table.trader_accesses).length))}</strong>
        </div>
        <div class="master-room-command-overview-card">
          <span>Выдачи</span>
          <strong>${escapeHtml(String(safeArray(table.grants).length))}</strong>
        </div>
      </div>
      <div class="master-room-command-grid">
        <div class="master-room-command-zone">
          <div class="master-room-command-zone-head">
            <div>
              <div class="master-room-command-zone-kicker">Table settings</div>
              <h4 class="master-room-command-zone-title">Параметры карты</h4>
            </div>
          </div>
          <div class="profile-grid master-room-form-grid-compact">
            <div class="filter-group">
              <label>Название стола</label>
              <input id="masterRoomTableTitle" type="text" value="${escapeHtml(tableDraft.title)}">
            </div>
            <div class="filter-group">
              <label>Статус</label>
              <input id="masterRoomTableStatus" type="text" value="${escapeHtml(tableDraft.status)}">
            </div>
            <div class="filter-group master-room-form-span">
              <label>Заметки ГМа по столу</label>
              <textarea id="masterRoomTableNotes" rows="4" placeholder="Секреты кампании, правила стола, доступы...">${escapeHtml(tableDraft.notes)}</textarea>
            </div>
          </div>
          <div class="cart-buttons master-room-action-row">
            <button class="btn btn-primary" type="button" id="masterRoomSaveTableBtn">Сохранить стол</button>
          </div>
        </div>
        <div class="master-room-command-zone master-room-command-zone-side">
          <div class="master-room-command-zone-head">
            <div>
              <div class="master-room-command-zone-kicker">Recruitment</div>
              <h4 class="master-room-command-zone-title">Поиск и доступ</h4>
            </div>
          </div>
          <div class="collection-toolbar compact-collection-toolbar master-room-toolbar">
            <div class="filter-group master-room-toolbar-field">
              <label>Поиск игрока по нику / email</label>
              <input id="masterRoomInviteQuery" type="text" value="${escapeHtml(MASTER_ROOM_STATE.inviteQuery || "")}" placeholder="Например: andersun">
            </div>
          </div>
          <div id="masterRoomUserSearchResults" class="master-room-results-box">
            ${renderMasterRoomUserSearchResults(table)}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderMasterRoomTableMode(table, canManage) {
  return `
    <div class="master-room-table-mode">
      ${renderMasterRoomLiveOverview(table, canManage)}
      <div class="master-room-table-mode-tools">
        ${renderMasterRoomCommandStrip(table, canManage)}
        ${renderMasterRoomDiceDock(table?.combat)}
      </div>
    </div>
  `;
}

function renderMasterRoomCombatStage(table, canManage, globalGmMode = false) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  const hasEntries = safeArray(combat.entries).length > 0;

  return `
    <div class="master-room-combat-mode master-room-combat-mode-ref" data-cabinet-anchor="battle">
      <div class="master-room-combat-ref-shell">
        <div class="master-room-combat-ref-main">
          ${hasEntries ? "" : `
            <div class="cabinet-block master-room-stage-panel master-room-combat-setup-note">
              <div class="master-room-panel-kicker">Подготовка боя</div>
              <h4 class="master-room-section-title">Собери сцену перед инициативой</h4>
              <div class="muted master-room-command-copy">Игроки подтягиваются из LSS через стол. Монстры добавляются мастером из Бестиария или вручную.</div>
            </div>
          `}
          ${renderCombatModule({
            table,
            tableTitle: table?.title || "Battle",
            combat,
            canManage,
            logFilter: MASTER_ROOM_STATE.combatLogFilter,
            hideSecondary: MASTER_ROOM_STATE.combatHideSecondary,
            diceType: MASTER_ROOM_STATE.combatDiceType,
          })}
        </div>
        <aside class="master-room-combat-ref-tools">
          ${canManage ? renderMasterRoomEnemyPanel(table) : ""}
          <div class="cabinet-block master-room-stage-panel master-room-combat-context-card">
            <div class="master-room-panel-kicker">Связанные модули</div>
            <h4 class="master-room-section-title">Бой внутри стола</h4>
            <div class="muted master-room-command-copy">Боевая вкладка использует LSS, Бестиарий и журнал Master Room, но не ломает их как отдельные модули.</div>
            <div class="master-room-command-strip-grid master-room-command-strip-grid-compact">
              <button class="btn master-room-command-strip-btn" type="button" data-master-room-stage-mode="table"><strong>Стол</strong><span>лобби</span></button>
              <button class="btn master-room-command-strip-btn" type="button" data-master-room-stage-mode="party"><strong>Партия</strong><span>LSS</span></button>
              <button class="btn master-room-command-strip-btn" type="button" data-master-room-stage-mode="journal"><strong>Журнал</strong><span>события</span></button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  `;
}

function renderMasterRoomJournalStage(table) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  return `
    <div class="cabinet-block master-room-stage-panel master-room-journal-stage-panel" data-cabinet-anchor="journal">
      <div class="flex-between master-room-section-head">
        <div>
          <div class="master-room-panel-kicker">Session journal</div>
          <h4 class="master-room-section-title">Журнал стола</h4>
          <div class="muted master-room-command-copy">События сцены, боя, броски, выдачи и системные отметки в одном месте.</div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <span class="meta-item">${escapeHtml(String(safeArray(combat.log).length))} событий</span>
          <span class="meta-item">Раунд ${escapeHtml(String(combat.round || 1))}</span>
        </div>
      </div>
      <div class="master-room-journal-stage-grid">
        <div class="master-room-event-journal-list">
          ${renderMasterRoomEventJournal(table)}
        </div>
        <div class="master-room-combat-log master-room-combat-log-immersive">
          ${renderMasterRoomCombatLogPanel(combat)}
        </div>
      </div>
    </div>
  `;
}

function renderMasterRoomParticipantsStage(table, canManage) {
  return `
    ${renderMasterRoomPartyOverview(table)}
    ${canManage ? `
      <div class="cabinet-block master-room-stage-panel">
        <div class="flex-between master-room-section-head master-room-section-head-tight">
          <div>
            <div class="muted master-room-section-kicker">Партия</div>
            <h4 class="master-room-section-title">Игроки за столом</h4>
          </div>
          <span class="meta-item">${safeArray(table?.members).length}</span>
        </div>
        ${renderMasterRoomParticipants(table)}
      </div>
    ` : ""}
  `;
}

function renderMasterRoomNonBattleStage(table, canManage) {
  if (!table) return "";

  const mode = normalizeMasterRoomStageMode(MASTER_ROOM_STATE.stageMode, canManage);
  let content = "";

  if (mode === "party") {
    content = renderMasterRoomParticipantsStage(table, canManage);
  } else if (mode === "lss") {
    content = renderMasterRoomLssBridge(table);
  } else if (mode === "settings") {
    content = renderMasterRoomCommandPanel(table, canManage);
  } else if (mode === "access") {
    content = renderMasterRoomTraderAccesses(table);
  } else if (mode === "grants") {
    content = renderMasterRoomGrantPanel(table);
  } else if (mode === "combat") {
    content = renderMasterRoomCombatStage(table, canManage);
  } else if (mode === "journal") {
    content = renderMasterRoomJournalStage(table);
  } else {
    content = renderMasterRoomTableMode(table, canManage);
  }

  return `
    <div class="master-room-main-grid master-room-main-grid-stage-mode master-room-main-grid-stage-${escapeHtml(mode)}">
      <div class="master-room-main-primary">
        <div class="master-room-stage-grid">
          <div class="master-room-stage-mode-stack">
            ${content}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderMasterRoomEmptyTabletop(canManage) {
  return `
    <section class="cabinet-block master-room-empty-tabletop">
      <div class="master-room-empty-tabletop-main">
        <div class="master-room-panel-kicker">Virtual tabletop</div>
        <h3 class="master-room-empty-tabletop-title">Стол ещё не выбран</h3>
        <div class="master-room-empty-tabletop-copy">
          Открой существующий стол или добавь новый через верхнюю панель. Здесь появятся сцена, фишки игроков из LSS, слой видимости, бой, торговцы и выдачи предметов.
        </div>
        <div class="master-room-empty-map">
          <div class="master-room-empty-map-compass">✦</div>
          <div class="master-room-empty-map-node master-room-empty-map-node-gm">GM</div>
          <div class="master-room-empty-map-node master-room-empty-map-node-party">Party</div>
          <div class="master-room-empty-map-node master-room-empty-map-node-lss">LSS</div>
          <div class="master-room-empty-map-node master-room-empty-map-node-combat">Battle</div>
        </div>
      </div>
      <aside class="master-room-empty-side">
        <div class="master-room-empty-step">
          <span>1</span>
          <strong>Назвать стол</strong>
          <small>Название, token и базовый слой доступа.</small>
        </div>
        <div class="master-room-empty-step">
          <span>2</span>
          <strong>Подключить LSS</strong>
          <small>Игрок выбирает персонажа и управляет раскрытием полей.</small>
        </div>
        <div class="master-room-empty-step">
          <span>3</span>
          <strong>Открыть сцену</strong>
          <small>${canManage ? "GM управляет боем, торговцами и выдачами." : "Игрок видит только раскрытый слой стола."}</small>
        </div>
      </aside>
    </section>
  `;
}

function normalizeMasterRoomCombat(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    active: Boolean(source.active),
    round: Math.max(1, safeNumber(source.round, 1)),
    turn_index: Math.max(0, safeNumber(source.turn_index, 0)),
    updated_at: source.updated_at || new Date().toISOString(),
    entries: safeArray(source.entries).map((entry, index) => ({
      entry_id: String(entry?.entry_id || (entry?.membership_id ? `member:${entry.membership_id}` : `enemy:${index + 1}`)),
      entry_type: String(entry?.entry_type || (entry?.membership_id ? "member" : "enemy")).trim(),
      membership_id: String(entry?.membership_id || ""),
      user_id: String(entry?.user_id || ""),
      selected_character_id: String(entry?.selected_character_id || ""),
      name: String(entry?.name || `Участник ${index + 1}`).trim(),
      role_in_table: normalizeMasterRoomRole(entry?.role_in_table),
      hp_current: Math.max(0, safeNumber(entry?.hp_current, 0)),
      hp_max: Math.max(0, safeNumber(entry?.hp_max, 0)),
      ac: Math.max(0, safeNumber(entry?.ac, 0)),
      initiative: safeNumber(entry?.initiative, 0),
      status: String(entry?.status || "ready").trim(),
      notes: String(entry?.notes || "").trim(),
      source: String(entry?.source || "table").trim(),
      enemy_ref: String(entry?.enemy_ref || "").trim(),
      portrait_url: String(entry?.portrait_url || "").trim(),
      level: Math.max(0, safeNumber(entry?.level, 0)),
      class_name: String(entry?.class_name || "").trim(),
      race: String(entry?.race || "").trim(),
      entity_kind: String(entry?.entity_kind || (entry?.entry_type === "enemy" ? "enemy" : "player")).trim(),
      visibility_preset: normalizeMasterRoomVisibility(entry?.visibility_preset),
      visibility_matrix: normalizeMasterRoomVisibilityMatrix(entry?.visibility_matrix, entry?.visibility_preset),
      abilities: entry?.abilities && typeof entry.abilities === "object" ? entry.abilities : {},
      attacks: safeArray(entry?.attacks),
      spells: safeArray(entry?.spells),
    })),
    log: safeArray(source.log).map((entry, index) => ({
      id: String(entry?.id || `combat_log_${index}`),
      membership_id: String(entry?.membership_id || ""),
      entry_id: String(entry?.entry_id || "").trim(),
      target_entry_id: String(entry?.target_entry_id || "").trim(),
      target_name: String(entry?.target_name || "").trim(),
      actor_name: String(entry?.actor_name || "Система").trim(),
      type: String(entry?.type || "note").trim(),
      event_type: String(entry?.event_type || entry?.type || "note").trim(),
      dice: String(entry?.dice || "").trim(),
      modifier: safeNumber(entry?.modifier, 0),
      roll_total: safeNumber(entry?.roll_total, 0),
      damage: safeNumber(entry?.damage, 0),
      damage_type: String(entry?.damage_type || "").trim(),
      outcome: String(entry?.outcome || "").trim(),
      visibility: normalizeMasterRoomScope(entry?.visibility),
      round: Math.max(1, safeNumber(entry?.round, 1)),
      reason: String(entry?.reason || "").trim(),
      text: String(entry?.text || "").trim(),
      created_at: entry?.created_at || new Date().toISOString(),
    })),
  };
}

function normalizeMasterRoomTable(table, index = 0) {
  const raw = table && typeof table === "object" ? table : {};
  return {
    id: String(raw.id || raw.table_id || `table_${index}`),
    owner_user_id: String(raw.owner_user_id || ""),
    title: String(raw.title || raw.name || `Стол ${index + 1}`).trim() || `Стол ${index + 1}`,
    token: String(raw.token || raw.code || "").trim(),
    status: String(raw.status || "active").trim() || "active",
    notes: String(raw.notes || "").trim(),
    trader_access_mode: String(raw.trader_access_mode || "open").trim() || "open",
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || new Date().toISOString(),
    members: safeArray(raw.members).map((member, memberIndex) => ({
      id: String(member?.id || `member_${memberIndex}`),
      user_id: String(member?.user_id || ""),
      nickname: String(member?.nickname || member?.email || `Игрок ${memberIndex + 1}`).trim(),
      email: String(member?.email || "").trim(),
      display_name: String(member?.display_name || "").trim(),
      role_in_table: normalizeMasterRoomRole(member?.role_in_table),
      visibility_preset: normalizeMasterRoomVisibility(member?.visibility_preset),
      selected_character_id: String(member?.selected_character_id || ""),
      selected_character_name: String(member?.selected_character_name || "").trim(),
      selected_character_name_source: String(member?.selected_character_name_source || "").trim(),
      selected_character_lss_name: String(member?.selected_character_lss_name || "").trim(),
      notes: String(member?.notes || "").trim(),
      hidden_sections: member?.hidden_sections && typeof member.hidden_sections === "object"
        ? member.hidden_sections
        : {},
      visibility_matrix: normalizeMasterRoomVisibilityMatrix(member?.visibility_matrix, member?.visibility_preset),
      character_sheet: member?.character_sheet && typeof member.character_sheet === "object"
        ? member.character_sheet
        : {},
      joined_at: member?.joined_at || new Date().toISOString(),
    })),
    trader_accesses: safeArray(raw.trader_accesses).map((entry, traderIndex) => ({
      id: String(entry?.id || `access_${traderIndex}`),
      trader_id: Number(entry?.trader_id || entry?.id || 0),
      name: String(entry?.name || `Trader #${entry?.trader_id || traderIndex + 1}`).trim(),
      notes: String(entry?.notes || "").trim(),
      is_enabled: Boolean(entry?.is_enabled ?? true),
    })),
    grants: safeArray(raw.grants).map((entry, grantIndex) => ({
      id: String(entry?.id || `grant_${grantIndex}`),
      membership_id: String(entry?.membership_id || ""),
      target_user_id: String(entry?.target_user_id || ""),
      item_id: Number(entry?.item_id || 0),
      item_name: String(entry?.item_name || entry?.custom_name || "").trim(),
      quantity: Math.max(1, safeNumber(entry?.quantity, 1)),
      notes: String(entry?.notes || "").trim(),
      created_by_nickname: String(entry?.created_by_nickname || "").trim(),
      created_at: entry?.created_at || new Date().toISOString(),
    })),
    viewer_can_manage: Boolean(raw.viewer_can_manage),
    combat: normalizeMasterRoomCombat(raw.combat),
  };
}

function ensureMasterRoomDefaults() {
  MASTER_ROOM_STATE.tables = safeArray(MASTER_ROOM_STATE.tables).map((table, index) =>
    normalizeMasterRoomTable(table, index)
  );

  if (MASTER_ROOM_STATE.activeTableId && MASTER_ROOM_STATE.tables.some((table) => table.id === MASTER_ROOM_STATE.activeTableId)) {
    return;
  }

  MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_STATE.tables[0]?.id || "";
}

function getMasterRoomActiveTable() {
  ensureMasterRoomDefaults();
  return MASTER_ROOM_STATE.tables.find((table) => table.id === MASTER_ROOM_STATE.activeTableId) || null;
}

function getCurrentLssCharacterName() {
  const profile = getLssProfile?.() || {};
  const raw = getLssRaw?.() || {};
  const rawEmbedded =
    raw && typeof raw?.data === "string"
      ? tryParseJson(raw.data) || {}
      : raw?.data && typeof raw.data === "object"
        ? raw.data
        : {};
  const shared = window.__sharedState?.lss?.profile || window.__sharedState?.lss?.raw || {};
  const direct = window.__LSS_EXPORT__ || window.__lssExport || {};
  return String(
    profile?.name ||
    profile?.info?.name ||
    raw?.name ||
    raw?.info?.name ||
    rawEmbedded?.name ||
    rawEmbedded?.info?.name ||
    shared?.name ||
    shared?.info?.name ||
    direct?.name ||
    direct?.info?.name ||
    ""
  ).trim();
}

function unwrapLssValue(node, fallback = "") {
  if (node == null) return fallback;
  if (["string", "number", "boolean"].includes(typeof node)) return node;
  if (typeof node === "object") {
    if ("value" in node) return unwrapLssValue(node.value, fallback);
    if ("score" in node) return unwrapLssValue(node.score, fallback);
  }
  return fallback;
}

function getCurrentLssCharacterSnapshot() {
  const profile = getLssProfile?.() || null;
  const raw = getLssRaw?.() || null;
  const rawEmbedded =
    raw && typeof raw?.data === "string"
      ? tryParseJson(raw.data) || null
      : raw?.data && typeof raw.data === "object"
        ? raw.data
        : null;
  const shared = window.__sharedState?.lss?.profile || window.__sharedState?.lss?.raw || {};
  const direct = window.__LSS_EXPORT__ || window.__lssExport || {};
  const source = (profile && typeof profile === "object" && Object.keys(profile).length
    ? profile
    : raw && typeof raw === "object" && Object.keys(raw).length
      ? rawEmbedded && typeof rawEmbedded === "object" && Object.keys(rawEmbedded).length
        ? rawEmbedded
        : raw
      : rawEmbedded && typeof rawEmbedded === "object" && Object.keys(rawEmbedded).length
        ? rawEmbedded
        : shared && typeof shared === "object" && Object.keys(shared).length
          ? shared
          : direct) || {};
  const info = source?.info && typeof source.info === "object" ? source.info : {};
  const vitality = source?.vitality && typeof source.vitality === "object" ? source.vitality : {};

  const hpMax = Math.max(1, safeNumber(unwrapLssValue(vitality["hp-max"] ?? vitality.hp_max ?? vitality.hpMax), 10));
  const hpCurrent = Math.max(0, safeNumber(unwrapLssValue(vitality["hp-current"] ?? vitality.hp_current ?? vitality.hpCurrent), hpMax));

  return {
    name: String(unwrapLssValue(source?.name) || unwrapLssValue(info?.name) || "").trim(),
    level: Math.max(1, safeNumber(unwrapLssValue(info?.level), 1)),
    class_name: String(unwrapLssValue(info?.charClass) || unwrapLssValue(info?.class) || "").trim(),
    race: String(unwrapLssValue(info?.race) || "").trim(),
    hp_current: hpCurrent,
    hp_max: hpMax,
    ac: Math.max(0, safeNumber(unwrapLssValue(vitality?.ac), 10)),
    initiative: safeNumber(unwrapLssValue(vitality?.initiative), 0),
  };
}

function getMasterRoomCharacterPool() {
  return safeArray(MASTER_ROOM_STATE.characterPool).map((entry) => ({
    id: Number(entry?.id || 0),
    name: String(entry?.name || "").trim(),
    class_name: String(entry?.class_name || "").trim(),
    level: safeNumber(entry?.level, 1),
    race: String(entry?.race || "").trim(),
    alignment: String(entry?.alignment || "").trim(),
  })).filter((entry) => entry.id > 0 && entry.name);
}

function getMasterRoomSelectedCharacterPoolEntry() {
  const value = String(MASTER_ROOM_STATE.selectedCharacterPoolValue || "").trim();
  if (!value.startsWith("character:")) return null;
  const id = safeNumber(value.split(":")[1], 0);
  if (!id) return null;
  return getMasterRoomCharacterPool().find((entry) => Number(entry.id) === id) || null;
}

function normalizeEnemyCatalogEntry(entry, index = 0) {
  const statblock = entry?.statblock && typeof entry.statblock === "object" ? entry.statblock : {};
  const abilities = statblock?.abilities && typeof statblock.abilities === "object" ? statblock.abilities : {};
  const attacks = safeArray(statblock?.actions).map((action, actionIndex) => ({
    id: String(action?.id || `${entry?.id || `enemy_${index}`}_action_${actionIndex}`),
    name: String(action?.name || `Действие ${actionIndex + 1}`).trim(),
    text: String(action?.text || "").trim(),
  }));
  const hpText = String(statblock?.hp || "").trim();
  const hpGuess = safeNumber((hpText.match(/\d+/) || [10])[0], 10);
  const acGuess = safeNumber(statblock?.ac, safeNumber((String(statblock?.ac || "").match(/\d+/) || [10])[0], 10));
  const initiativeGuess = safeNumber(statblock?.initiative, safeNumber((String(statblock?.initiative || "").match(/[+-]?\d+/) || [0])[0], 0));

  return {
    id: String(entry?.id || `enemy_${index}`),
    title: String(entry?.title || entry?.name || `Противник ${index + 1}`).trim(),
    subtitle: String(entry?.subtitle || "").trim(),
    summary: String(entry?.summary || "").trim(),
    source: String(entry?.source || "encyclopedia").trim(),
    hp: Math.max(1, hpGuess),
    ac: Math.max(0, acGuess),
    initiative: initiativeGuess,
    attacks,
    abilities,
    spells: [],
  };
}

async function ensureMasterRoomEnemyCatalog() {
  if (MASTER_ROOM_STATE.enemyCatalog.length) return MASTER_ROOM_STATE.enemyCatalog;

  try {
    await loadBestiari();
  } catch (_) {}

  const bestiariEntries = safeArray(getBestiariState?.()?.entries).filter((entry) => String(entry?.category || "") === "monsters");
  const fallbackEntries = safeArray(CODEX_ENTRIES).filter((entry) => String(entry?.category || "") === "monsters");
  const sourceEntries = bestiariEntries.length ? bestiariEntries : fallbackEntries;

  MASTER_ROOM_STATE.enemyCatalog = sourceEntries.map((entry, index) => normalizeEnemyCatalogEntry(entry, index));
  return MASTER_ROOM_STATE.enemyCatalog;
}

async function warmMasterRoomReferenceData() {
  const tasks = [];

  if (!MASTER_ROOM_STATE.allTraders.length) {
    tasks.push(
      fetchTraders()
        .then((payload) => {
          MASTER_ROOM_STATE.allTraders = safeArray(payload?.traders).map((trader) => ({
            id: Number(trader?.id || 0),
            name: String(trader?.name || "").trim(),
            type: String(trader?.type || "").trim(),
            region: String(trader?.region || "").trim(),
          })).filter((trader) => trader.id > 0);
        })
        .catch(() => {})
    );
  }

  if (!MASTER_ROOM_STATE.enemyCatalog.length) {
    tasks.push(ensureMasterRoomEnemyCatalog().catch(() => []));
  }

  if (!MASTER_ROOM_STATE.characterPool.length) {
    tasks.push(
      fetchAccount()
        .then((payload) => {
          MASTER_ROOM_STATE.characterPool = safeArray(payload?.characters);
        })
        .catch(() => {})
    );
  }

  if (!tasks.length) return;

  await Promise.allSettled(tasks);

  if (CABINET_STATE.activeTab === "masterroom" && isCabinetOpen()) {
    renderMasterRoom();
  }
}

function getCurrentUserId() {
  return String(getCurrentUser()?.id || "").trim();
}

function hasGlobalGmMode() {
  return getCurrentRole() === "gm";
}

function getMasterRoomCurrentMembership(table) {
  const currentUserId = getCurrentUserId();
  return safeArray(table?.members).find((member) => String(member.user_id || "") === currentUserId) || null;
}

function canManageMasterRoomTable(table) {
  if (!table) return false;
  if (table.viewer_can_manage) return true;
  const currentUserId = getCurrentUserId();
  if (!currentUserId) return false;
  if (String(table.owner_user_id || "") === currentUserId) return true;
  const membership = getMasterRoomCurrentMembership(table);
  return String(membership?.role_in_table || "") === "gm";
}

function getMasterRoomCreateDraft() {
  MASTER_ROOM_STATE.createDraft = {
    title: "",
    token: "",
    ...(MASTER_ROOM_STATE.createDraft || {}),
  };
  return MASTER_ROOM_STATE.createDraft;
}

function clearMasterRoomCreateDraft() {
  MASTER_ROOM_STATE.createDraft = { title: "", token: "" };
}

function getMasterRoomTableDraft(table) {
  if (!table) return { title: "", status: "", notes: "" };
  MASTER_ROOM_STATE.tableDrafts ??= {};
  const tableId = String(table.id || "");
  const existing = MASTER_ROOM_STATE.tableDrafts[tableId] || {};
  MASTER_ROOM_STATE.tableDrafts[tableId] = {
    title: existing.title ?? String(table.title || ""),
    status: existing.status ?? String(table.status || ""),
    notes: existing.notes ?? String(table.notes || ""),
  };
  return MASTER_ROOM_STATE.tableDrafts[tableId];
}

function clearMasterRoomTableDraft(tableId) {
  const key = String(tableId || "");
  if (!key || !MASTER_ROOM_STATE.tableDrafts) return;
  delete MASTER_ROOM_STATE.tableDrafts[key];
}

function applyMasterRoomTableResponse(payload) {
  const table = payload?.table ? normalizeMasterRoomTable(payload.table, 0) : null;
  if (!table) return;

  const index = MASTER_ROOM_STATE.tables.findIndex((entry) => entry.id === table.id);
  if (index >= 0) {
    MASTER_ROOM_STATE.tables[index] = table;
  } else {
    MASTER_ROOM_STATE.tables = [table, ...MASTER_ROOM_STATE.tables];
  }
  MASTER_ROOM_STATE.activeTableId = table.id;
  MASTER_ROOM_STATE.source = "api";
  ensureMasterRoomDefaults();
  try {
    window.dispatchEvent(new CustomEvent("dnd:party:changed", { detail: { table } }));
  } catch (_) {}
}

function applyAndRenderMasterRoom(payload) {
  applyMasterRoomTableResponse(payload);
  renderMasterRoom();
}

function stopMasterRoomPolling() {
  if (MASTER_ROOM_STATE.pollTimer) {
    clearInterval(MASTER_ROOM_STATE.pollTimer);
    MASTER_ROOM_STATE.pollTimer = null;
  }
}

function isMasterRoomEditingElementActive() {
  const active = document.activeElement;
  if (!active || typeof active.closest !== "function") return false;
  if (!active.closest("#cabinet-masterroom")) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
}

function ensureMasterRoomPolling() {
  stopMasterRoomPolling();
  if (CABINET_STATE.activeTab !== "masterroom" || !isCabinetOpen()) return;
  MASTER_ROOM_STATE.pollTimer = window.setInterval(async () => {
    const now = Date.now();
    if (MASTER_ROOM_STATE.pollInFlight || now < MASTER_ROOM_STATE.pollPausedUntil) return;
    MASTER_ROOM_STATE.pollInFlight = true;
    try {
      const activeBefore = MASTER_ROOM_STATE.activeTableId;
      await loadMasterRoom({ silent: true, fromPoll: true });
      if (activeBefore) {
        MASTER_ROOM_STATE.activeTableId = activeBefore;
        ensureMasterRoomDefaults();
      }
    } finally {
      MASTER_ROOM_STATE.pollInFlight = false;
    }
  }, 15000);
}

async function loadMasterRoomUsers(query) {
  const needle = String(query || "").trim();
  if (!needle) {
    MASTER_ROOM_STATE.userSearchResults = [];
    return [];
  }

  const data = await apiClientGet(`/gm/users/search?q=${encodeURIComponent(needle)}`);
  MASTER_ROOM_STATE.userSearchResults = safeArray(data?.users);
  return MASTER_ROOM_STATE.userSearchResults;
}

async function loadMasterRoomTraders(query) {
  const needle = String(query || "").trim();
  const data = await apiClientGet(`/gm/traders/search?q=${encodeURIComponent(needle)}`);
  MASTER_ROOM_STATE.traderSearchResults = safeArray(data?.traders);
  return MASTER_ROOM_STATE.traderSearchResults;
}

async function loadMasterRoomItems(query) {
  const needle = String(query || "").trim();
  if (!needle) {
    MASTER_ROOM_STATE.itemSearchResults = [];
    return [];
  }

  const data = await apiClientGet(`/gm/items/search?q=${encodeURIComponent(needle)}`);
  MASTER_ROOM_STATE.itemSearchResults = safeArray(data?.items);
  return MASTER_ROOM_STATE.itemSearchResults;
}

async function loadMasterRoom(options = {}) {
  const silent = Boolean(options?.silent);
  const fromPoll = Boolean(options?.fromPoll);
  MASTER_ROOM_STATE.loaded = true;
  try {
    const data = await apiClientGet("/gm/master-room");
    MASTER_ROOM_STATE.tables = safeArray(data?.tables).map((table, index) => normalizeMasterRoomTable(table, index));
    MASTER_ROOM_STATE.source = "api";
    MASTER_ROOM_STATE.pollFailures = 0;
    MASTER_ROOM_STATE.pollPausedUntil = 0;
    ensureMasterRoomDefaults();
    MASTER_ROOM_STATE.createOpen = MASTER_ROOM_STATE.tables.length === 0;
    if (!MASTER_ROOM_STATE.selectedCharacterPoolValue) {
      MASTER_ROOM_STATE.selectedCharacterPoolValue = "lss-current";
    }
  } catch (error) {
    if (silent) {
      MASTER_ROOM_STATE.pollFailures = Math.min(10, safeNumber(MASTER_ROOM_STATE.pollFailures, 0) + 1);
      MASTER_ROOM_STATE.source = MASTER_ROOM_STATE.tables.length ? "stale" : "error";
      if (MASTER_ROOM_STATE.pollFailures >= 2) {
        MASTER_ROOM_STATE.pollPausedUntil = Date.now() + Math.min(120000, 30000 * MASTER_ROOM_STATE.pollFailures);
      }
      return MASTER_ROOM_STATE.tables;
    }

    MASTER_ROOM_STATE.tables = [];
    MASTER_ROOM_STATE.source = "error";
    MASTER_ROOM_STATE.createOpen = true;
    showToast(error.message || "Не удалось загрузить Master Room");
  }
  if (!fromPoll) {
    void warmMasterRoomReferenceData();
  }
  if (!fromPoll) ensureMasterRoomPolling();
  if (!fromPoll || !isMasterRoomEditingElementActive()) renderMasterRoom();
  try {
    window.dispatchEvent(new CustomEvent("dnd:party:changed", { detail: { tables: MASTER_ROOM_STATE.tables } }));
  } catch (_) {}
  return MASTER_ROOM_STATE.tables;
}

function renderMasterRoomUserSearchResults(table) {
  if (!MASTER_ROOM_STATE.inviteQuery.trim()) return "";

  const existing = new Set(safeArray(table?.members).map((member) => String(member.user_id || "").trim()));
  const users = MASTER_ROOM_STATE.userSearchResults.filter((user) => !existing.has(String(user.id || "")));

  if (!users.length) {
    return `<div class="muted" style="font-size:0.8rem;">Совпадений не найдено.</div>`;
  }

  return users.map((user) => `
    <div class="cabinet-block" style="padding:10px 12px; margin-top:8px;">
      <div class="flex-between" style="gap:10px; flex-wrap:wrap;">
        <div>
          <div style="font-weight:800;">${escapeHtml(user.nickname || user.email || "Игрок")}</div>
          <div class="muted" style="font-size:0.8rem;">${escapeHtml(user.email || "")}</div>
        </div>
        <button class="btn btn-primary" type="button" data-master-room-add-user-id="${escapeHtml(String(user.id || ""))}">
          Добавить
        </button>
      </div>
    </div>
  `).join("");
}

function renderMasterRoomItemSearchResults() {
  return safeArray(MASTER_ROOM_STATE.itemSearchResults).map((item) => `
    <div class="cabinet-block" style="padding:10px 12px; margin-top:8px;">
      <div class="flex-between" style="gap:10px; flex-wrap:wrap;">
        <div>
          <div style="font-weight:800;">${escapeHtml(item.name || "Предмет")}</div>
          <div class="muted" style="font-size:0.8rem;">${escapeHtml(item.category || "")} ${item.rarity ? `• ${escapeHtml(item.rarity)}` : ""}</div>
        </div>
        <button class="btn btn-primary" type="button" data-master-room-grant-item-id="${escapeHtml(String(item.id || ""))}">
          Выдать
        </button>
      </div>
    </div>
  `).join("");
}

function patchMasterRoomResults(containerId, html) {
  const container = getEl(containerId);
  if (!container) return;
  container.innerHTML = html;
  bindMasterRoomActions();
}

function restoreMasterRoomInputCursor(inputId, cursor) {
  const nextInput = getEl(inputId);
  if (!nextInput) return;
  nextInput.focus();
  try {
    nextInput.setSelectionRange(cursor, cursor);
  } catch (_) {}
}

function bindMasterRoomDraftInputs() {
  const createTitle = getEl("masterRoomCreateTitle");
  if (createTitle && createTitle.dataset.boundMasterRoomCreateDraft !== "1") {
    createTitle.dataset.boundMasterRoomCreateDraft = "1";
    createTitle.addEventListener("input", () => {
      getMasterRoomCreateDraft().title = createTitle.value || "";
    });
  }

  const createToken = getEl("masterRoomCreateToken");
  if (createToken && createToken.dataset.boundMasterRoomCreateDraft !== "1") {
    createToken.dataset.boundMasterRoomCreateDraft = "1";
    createToken.addEventListener("input", () => {
      getMasterRoomCreateDraft().token = createToken.value || "";
    });
  }

  const active = getMasterRoomActiveTable();
  if (!active) return;
  const draft = getMasterRoomTableDraft(active);
  [
    ["masterRoomTableTitle", "title"],
    ["masterRoomTableStatus", "status"],
    ["masterRoomTableNotes", "notes"],
  ].forEach(([id, key]) => {
    const input = getEl(id);
    if (!input || input.dataset.boundMasterRoomTableDraft === "1") return;
    input.dataset.boundMasterRoomTableDraft = "1";
    input.addEventListener("input", () => {
      draft[key] = input.value || "";
    });
  });
}

function getMasterRoomMemberById(table, memberId) {
  return safeArray(table?.members).find((entry) => String(entry.id || "") === String(memberId || ""));
}

function getMasterRoomCombatEntry(table, membershipId) {
  return safeArray(table?.combat?.entries).find((entry) => String(entry.membership_id || "") === String(membershipId || ""));
}

function getMasterRoomCombatEntryById(table, entryId) {
  return safeArray(table?.combat?.entries).find((entry) => String(entry.entry_id || "") === String(entryId || ""));
}

function renderMasterRoomVisibilityMatrix(member) {
  const matrix = getMasterRoomMemberVisibilityMatrix(member);
  return `
    <div class="master-room-visibility-matrix">
      ${getMasterRoomVisibilitySections().map((section) => `
        <label class="master-room-visibility-cell">
          <span>${escapeHtml(section.label)}</span>
          <select data-master-room-visibility-scope="${escapeHtml(member.id)}" data-master-room-visibility-key="${escapeHtml(section.key)}">
            ${["public", "gm_only", "owner_only", "revealed"].map((scope) => `
              <option value="${escapeHtml(scope)}" ${matrix[section.key] === scope ? "selected" : ""}>${escapeHtml(masterRoomScopeLabel(scope))}</option>
            `).join("")}
          </select>
        </label>
      `).join("")}
    </div>
  `;
}

function renderMasterRoomFieldVisibilityEditor(member) {
  const table = getMasterRoomActiveTable();
  const canEdit = canEditMasterRoomMemberVisibility(member, table);
  const matrix = getMasterRoomMemberVisibilityMatrix(member);
  const fields = getMasterRoomMemberVisibilityFields(member);
  const summary = countMasterRoomOpenVisibilityFields(member);
  const disabledAttr = canEdit ? "" : "disabled";

  return `
    <div class="master-room-field-visibility">
      <div class="flex-between master-room-field-visibility-head">
        <div>
          <div class="muted master-room-section-kicker">LSS visibility</div>
          <h5 class="master-room-field-visibility-title">Что видно за столом</h5>
          <div class="muted master-room-command-copy">
            ${canEdit
              ? "Настройка полей LSS-фишки: что раскрыто партии, что видно только владельцу, а что остаётся в GM-слое."
              : "Просмотр текущего слоя видимости. Менять его может владелец персонажа или GM стола."}
          </div>
        </div>
        <div class="master-room-visibility-meter master-room-field-visibility-summary">
          <span>Открыто партии</span>
          <strong>${escapeHtml(String(summary.open))}/${escapeHtml(String(summary.total))}</strong>
        </div>
      </div>
      <div class="master-room-field-visibility-grid">
        ${getMasterRoomVisibilityFieldGroups().map((group) => {
          const sectionScope = normalizeMasterRoomScope(matrix[group.key]);
          return `
            <section class="master-room-field-visibility-group">
              <div class="master-room-field-visibility-group-head">
                <strong>${escapeHtml(group.label)}</strong>
                <span>${escapeHtml(masterRoomScopeLabel(sectionScope))}</span>
              </div>
              <div class="master-room-field-visibility-list">
                ${group.fields.map((field) => {
                  const explicitScope = fields?.[group.key]?.[field.key] || "";
                  const resolvedScope = getMasterRoomFieldScope(member, group.key, field.key);
                  return `
                    <label class="master-room-field-visibility-row">
                      <span>
                        <strong>${escapeHtml(field.label)}</strong>
                        <small>${explicitScope ? escapeHtml(masterRoomScopeLabel(resolvedScope)) : `наследует: ${escapeHtml(masterRoomScopeLabel(sectionScope))}`}</small>
                      </span>
                      <select ${disabledAttr} data-master-room-field-visibility-member="${escapeHtml(member.id)}" data-master-room-field-visibility-group="${escapeHtml(group.key)}" data-master-room-field-visibility-key="${escapeHtml(field.key)}">
                        <option value="" ${explicitScope ? "" : "selected"}>inherit</option>
                        ${["public", "revealed", "owner_only", "gm_only"].map((scope) => `
                          <option value="${escapeHtml(scope)}" ${explicitScope === scope ? "selected" : ""}>${escapeHtml(masterRoomScopeLabel(scope))}</option>
                        `).join("")}
                      </select>
                    </label>
                  `;
                }).join("")}
              </div>
            </section>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

function renderMasterRoomCharacterSheet(member) {
  const table = getMasterRoomActiveTable();
  const sheet = member?.character_sheet && typeof member.character_sheet === "object" ? member.character_sheet : {};
  const identity = sheet.identity && typeof sheet.identity === "object" ? sheet.identity : {};
  const combat = sheet.combat && typeof sheet.combat === "object" ? sheet.combat : {};
  const stats = sheet.stats && typeof sheet.stats === "object" ? sheet.stats : {};
  const story = sheet.story && typeof sheet.story === "object" ? sheet.story : {};
  const spells = sheet.spells && typeof sheet.spells === "object" ? sheet.spells : {};
  const inventory = sheet.inventory && typeof sheet.inventory === "object" ? sheet.inventory : {};
  const equipment = sheet.equipment && typeof sheet.equipment === "object" ? sheet.equipment : {};
  const notes = sheet.notes && typeof sheet.notes === "object" ? sheet.notes : {};

  const statEntries = Object.entries(stats).slice(0, 6);
  const inventoryEntries = safeArray(inventory.items).slice(0, 4);
  const equipmentEntries = safeArray(equipment.weapons || equipment.items).slice(0, 4);
  const spellSlots = Object.entries(spells.slots || {}).slice(0, 4);
  const noteEntries = safeArray(notes.entries).slice(0, 3);
  const canSee = (groupKey, fieldKey) => canViewMasterRoomMemberField(member, groupKey, fieldKey, table);
  const canSeeName = canSee("identity", "name");
  const canSeePortrait = canSee("identity", "portrait");
  const canSeeClass = canSee("identity", "class_level_race");
  const canSeeBackground = canSee("identity", "background");
  const canSeeHp = canSee("combat", "hp");
  const canSeeAc = canSee("combat", "ac");
  const canSeeInitiative = canSee("combat", "initiative");
  const canSeeStats = canSee("stats", "abilities");
  const canSeeSpells = canSee("spells", "slots") || canSee("spells", "prepared") || canSee("spells", "known");
  const canSeeInventory = canSee("inventory", "items") || canSee("inventory", "currency") || canSee("inventory", "consumables");
  const canSeeEquipment = canSee("equipment", "weapons") || canSee("equipment", "armor") || canSee("equipment", "attunement");
  const canSeeStory = canSee("story", "personality") || canSee("story", "quests") || canSee("story", "relationships");
  const canSeeNotes = canSee("notes", "gm_notes") || canSee("notes", "private_notes") || canSee("notes", "secrets");
  const visibleName = canSeeName
    ? (identity.name || member?.selected_character_name || member?.nickname || "Персонаж")
    : "Скрытый персонаж";
  const visibleClassLine = canSeeClass
    ? `${escapeHtml(identity.class_name || "class")} ${identity.subclass ? `• ${escapeHtml(identity.subclass)}` : ""} ${identity.race ? `• ${escapeHtml(identity.race)}` : ""}`
    : "Класс, уровень и раса скрыты";

  return `
    <div class="cabinet-block master-room-sheet-card">
      <div class="flex-between" style="gap:12px; align-items:flex-start; flex-wrap:wrap; margin-bottom:10px;">
        <div>
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">LSS-like sheet view</div>
          <h4 style="margin:4px 0 6px;">${escapeHtml(visibleName)}</h4>
          <div class="muted" style="font-size:0.82rem;">${visibleClassLine}</div>
        </div>
        <div class="trader-meta" style="gap:6px; flex-wrap:wrap;">
          ${canSeePortrait && sheet.portrait_url ? `<img src="${escapeHtml(sheet.portrait_url)}" alt="${escapeHtml(visibleName || "portrait")}" class="master-room-sheet-avatar">` : ""}
          ${canSeeHp && combat.hp_max ? `<span class="meta-item">HP ${escapeHtml(String(combat.hp_current || 0))}/${escapeHtml(String(combat.hp_max || 0))}</span>` : ""}
          ${canSeeAc && combat.ac ? `<span class="meta-item">AC ${escapeHtml(String(combat.ac || 0))}</span>` : ""}
          ${canSeeInitiative && (combat.initiative || combat.initiative === 0) ? `<span class="meta-item">Init ${escapeHtml(String(combat.initiative || 0))}</span>` : ""}
        </div>
      </div>
      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px;">
        ${canSeeClass || canSeeBackground ? `<div class="stat-box" style="min-height:auto; padding:12px;">
          <div class="muted">Identity</div>
          <div style="margin-top:8px; font-size:0.86rem; line-height:1.55;">
            ${canSeeBackground && identity.background ? `${escapeHtml(identity.background)}<br>` : ""}
            ${canSeeBackground && identity.alignment ? `${escapeHtml(identity.alignment)}<br>` : ""}
            ${canSeeClass ? `lvl ${escapeHtml(String(identity.level || 1))}` : ""}
          </div>
        </div>` : renderMasterRoomLockedField("Identity")}
        ${statEntries.length && canSeeStats ? `
          <div class="stat-box" style="min-height:auto; padding:12px;">
            <div class="muted">Stats</div>
            <div class="master-room-mini-grid" style="margin-top:8px;">
              ${statEntries.map(([key, value]) => `<span class="meta-item">${escapeHtml(String(key).toUpperCase())}: ${escapeHtml(String(value))}</span>`).join("")}
            </div>
          </div>
        ` : statEntries.length ? renderMasterRoomLockedField("Stats") : ""}
        ${spellSlots.length && canSeeSpells ? `
          <div class="stat-box" style="min-height:auto; padding:12px;">
            <div class="muted">Spells</div>
            <div class="master-room-mini-grid" style="margin-top:8px;">
              ${spellSlots.map(([key, value]) => `<span class="meta-item">${escapeHtml(String(key))}: ${escapeHtml(String(value))}</span>`).join("")}
            </div>
          </div>
        ` : spellSlots.length ? renderMasterRoomLockedField("Spells") : ""}
        ${inventoryEntries.length && canSeeInventory ? `
          <div class="stat-box" style="min-height:auto; padding:12px;">
            <div class="muted">Inventory</div>
            <div style="margin-top:8px; font-size:0.84rem; line-height:1.5;">${inventoryEntries.map((item) => escapeHtml(item)).join("<br>")}</div>
          </div>
        ` : inventoryEntries.length ? renderMasterRoomLockedField("Inventory") : ""}
        ${equipmentEntries.length && canSeeEquipment ? `
          <div class="stat-box" style="min-height:auto; padding:12px;">
            <div class="muted">Equipment</div>
            <div style="margin-top:8px; font-size:0.84rem; line-height:1.5;">${equipmentEntries.map((item) => escapeHtml(item)).join("<br>")}</div>
          </div>
        ` : equipmentEntries.length ? renderMasterRoomLockedField("Equipment") : ""}
      </div>
      ${story.background || story.personality || noteEntries.length ? `
        <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; margin-top:10px;">
          ${story.background ? (canSeeStory ? `<div class="stat-box" style="min-height:auto; padding:12px;"><div class="muted">Background</div><div style="margin-top:8px; font-size:0.84rem; line-height:1.55;">${escapeHtml(clampText(story.background, 420))}</div></div>` : renderMasterRoomLockedField("Background")) : ""}
          ${story.personality ? (canSeeStory ? `<div class="stat-box" style="min-height:auto; padding:12px;"><div class="muted">Personality</div><div style="margin-top:8px; font-size:0.84rem; line-height:1.55;">${escapeHtml(clampText(story.personality, 320))}</div></div>` : renderMasterRoomLockedField("Personality")) : ""}
          ${noteEntries.length ? (canSeeNotes ? `<div class="stat-box" style="min-height:auto; padding:12px;"><div class="muted">Notes</div><div style="margin-top:8px; font-size:0.84rem; line-height:1.55;">${noteEntries.map((item) => escapeHtml(clampText(item, 160))).join("<br>")}</div></div>` : renderMasterRoomLockedField("Notes")) : ""}
        </div>
      ` : ""}
      ${renderMasterRoomFieldVisibilityEditor(member)}
    </div>
  `;
}

function renderMasterRoomParticipants(table) {
  if (!table?.members?.length) {
    return `<div class="cabinet-block"><p>Участников пока нет.</p></div>`;
  }

  const currentUserId = getCurrentUserId();
  const lss = getCurrentLssCharacterSnapshot();
  const canManage = canManageMasterRoomTable(table);
  const characterPoolOptions = getMasterRoomCharacterPool()
    .map((entry) => `<option value="${escapeHtml(String(entry.id))}">${escapeHtml(entry.name)}${entry.class_name ? ` • ${escapeHtml(entry.class_name)}` : ""}${entry.level ? ` • lvl ${escapeHtml(String(entry.level))}` : ""}</option>`)
    .join("");

  return table.members.map((member) => {
    const characterDraft = Object.prototype.hasOwnProperty.call(MASTER_ROOM_STATE.memberCharacterDrafts, member.id)
      ? MASTER_ROOM_STATE.memberCharacterDrafts[member.id]
      : member.selected_character_name || "";

    return `
    <div class="cabinet-block" style="padding:12px; margin-bottom:10px;">
      <div class="flex-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div style="font-weight:800;">${escapeHtml(member.nickname)}</div>
          <div class="muted" style="font-size:0.8rem;">
            ${escapeHtml(member.email || "email не задан")}
            • ${member.role_in_table === "gm" ? "ГМ" : "Игрок"}
            ${String(member.user_id || "") === currentUserId ? " • это ты" : ""}
          </div>
        </div>
        <button class="btn btn-danger" type="button" data-master-room-remove-member="${escapeHtml(member.id)}">
          Убрать
        </button>
      </div>

      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px;">
        <div class="filter-group">
          <label>Роль в столе</label>
          <select data-master-room-member-role="${escapeHtml(member.id)}">
            <option value="player" ${member.role_in_table === "player" ? "selected" : ""}>player</option>
            <option value="gm" ${member.role_in_table === "gm" ? "selected" : ""}>gm</option>
          </select>
        </div>
        <div class="filter-group">
          <label>Видимость персонажа</label>
          <select data-master-room-member-visibility="${escapeHtml(member.id)}">
            <option value="private" ${member.visibility_preset === "private" ? "selected" : ""}>private</option>
            <option value="basic" ${member.visibility_preset === "basic" ? "selected" : ""}>basic</option>
            <option value="sheet" ${member.visibility_preset === "sheet" ? "selected" : ""}>sheet</option>
            <option value="full" ${member.visibility_preset === "full" ? "selected" : ""}>full</option>
          </select>
        </div>
        <div class="filter-group">
          <label>Персонаж</label>
          <input type="text" value="${escapeHtml(characterDraft)}" data-master-room-member-character="${escapeHtml(member.id)}" placeholder="Имя персонажа">
          <div class="muted" style="font-size:0.76rem; margin-top:6px;">Приоритет имени: ручное имя за столом → персонаж аккаунта → имя из LSS.</div>
          <div class="trader-meta" style="gap:6px; flex-wrap:wrap; margin-top:8px;">
            <span class="meta-item">${escapeHtml(member.selected_character_name_source || "fallback")}</span>
            ${member.selected_character_lss_name ? `<span class="meta-item">LSS: ${escapeHtml(member.selected_character_lss_name)}</span>` : ""}
          </div>
          ${
            String(member.user_id || "") === currentUserId && lss.name
              ? `<div class="cart-buttons" style="margin-top:8px; gap:6px;">
                  <button class="btn btn-primary" type="button" data-master-room-use-lss="${escapeHtml(member.id)}">Импорт из LSS</button>
                  <span class="meta-item">LSS: ${escapeHtml(lss.name)}${lss.class_name ? ` • ${escapeHtml(lss.class_name)}` : ""}${lss.level ? ` • lvl ${escapeHtml(String(lss.level))}` : ""}</span>
                </div>`
              : ""
          }
          ${
            String(member.user_id || "") === currentUserId && characterPoolOptions
              ? `<div class="filter-group" style="margin-top:8px;">
                  <label>Пул персонажей аккаунта</label>
                  <select data-master-room-member-character-select="${escapeHtml(member.id)}">
                    <option value="">Выбери персонажа</option>
                    ${characterPoolOptions}
                  </select>
                </div>`
              : ""
          }
        </div>
      </div>
      ${canManage ? `
        <div style="margin-top:10px;">
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Visibility matrix</div>
          ${renderMasterRoomVisibilityMatrix(member)}
        </div>
      ` : ""}
    </div>
  `;
  }).join("");
}

function renderMasterRoomTraderAccesses(table) {
  const accesses = safeArray(table?.trader_accesses);
  const currentLabel = table?.trader_access_mode === "restricted" ? "restricted" : "open";
  const enabledIds = new Set(accesses.map((entry) => Number(entry?.trader_id || 0)));
  const availableTraderOptions = safeArray(MASTER_ROOM_STATE.allTraders).filter((trader) => !enabledIds.has(Number(trader.id || 0)));

  return `
    <div class="cabinet-block master-room-stage-panel master-room-ops-card">
      <div class="flex-between" style="gap:12px; flex-wrap:wrap;">
        <div>
          <h4 style="margin:0 0 6px 0;">Доступ к торговцам</h4>
          <div class="muted" style="font-size:0.82rem;">В режиме <strong>${escapeHtml(currentLabel)}</strong> игроки видят либо всех торговцев, либо только разрешённых ГМом.</div>
        </div>
        <div class="filter-group" style="min-width:180px;">
          <label>Режим доступа</label>
          <select id="masterRoomTraderAccessMode">
            <option value="open" ${table?.trader_access_mode !== "restricted" ? "selected" : ""}>open</option>
            <option value="restricted" ${table?.trader_access_mode === "restricted" ? "selected" : ""}>restricted</option>
          </select>
        </div>
      </div>

      <div class="collection-toolbar compact-collection-toolbar" style="margin-top:10px; align-items:end;">
        <div class="filter-group" style="min-width:280px; flex:1 1 280px;">
          <label>Добавить торговца в стол</label>
          <select id="masterRoomTraderSelect">
            <option value="">Выбери торговца</option>
            ${availableTraderOptions.map((trader) => `
              <option value="${escapeHtml(String(trader.id))}">
                ${escapeHtml(trader.name)}${trader.type ? ` • ${escapeHtml(trader.type)}` : ""}${trader.region ? ` • ${escapeHtml(trader.region)}` : ""}
              </option>
            `).join("")}
          </select>
        </div>
        <button class="btn btn-primary" type="button" id="masterRoomAddTraderBtn">Открыть доступ</button>
      </div>

      <div style="margin-top:10px;">
        ${accesses.length ? accesses.map((entry) => `
          <div class="cabinet-block" style="padding:10px 12px; margin-top:8px;">
            <div class="flex-between" style="gap:10px; flex-wrap:wrap;">
              <div>
                <div style="font-weight:800;">${escapeHtml(entry.name || "Торговец")}</div>
                <div class="muted" style="font-size:0.8rem;">ID: ${escapeHtml(String(entry.trader_id || ""))}</div>
              </div>
              <button class="btn btn-danger" type="button" data-master-room-remove-trader-id="${escapeHtml(String(entry.trader_id || ""))}">
                Закрыть доступ
              </button>
            </div>
          </div>
        `).join("") : `<div class="muted" style="margin-top:8px;">Разрешённых торговцев пока нет.</div>`}
      </div>
    </div>
  `;
}

function renderMasterRoomGrantPanel(table) {
  const playerOptions = safeArray(table?.members)
    .filter((member) => member.role_in_table !== "gm")
    .map((member) => `<option value="${escapeHtml(member.id)}">${escapeHtml(member.nickname)}</option>`)
    .join("");

  return `
    <div class="cabinet-block master-room-stage-panel master-room-ops-card">
      <h4 style="margin:0 0 8px 0;">Ручная выдача предметов</h4>

      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px;">
        <div class="filter-group">
          <label>Игрок</label>
          <select id="masterRoomGrantMemberId">
            <option value="">Выбери игрока</option>
            ${playerOptions}
          </select>
        </div>
        <div class="filter-group">
          <label>Количество</label>
          <input id="masterRoomGrantQuantity" type="number" min="1" step="1" value="${escapeHtml(String(MASTER_ROOM_STATE.grantQuantity || 1))}">
        </div>
        <div class="filter-group" style="grid-column:1 / -1;">
          <label>Найти предмет</label>
          <input id="masterRoomItemSearchInput" type="text" value="${escapeHtml(MASTER_ROOM_STATE.itemSearchQuery || "")}" placeholder="Название предмета">
        </div>
      </div>

      <div style="margin-top:8px;">
        <div id="masterRoomItemSearchResults">
        ${renderMasterRoomItemSearchResults()}
        </div>
      </div>

      <div style="margin-top:10px;">
        <h5 style="margin:0 0 8px 0;">Последние выдачи</h5>
        ${safeArray(table?.grants).length ? safeArray(table.grants).map((grant) => `
          <div class="cabinet-block" style="padding:10px 12px; margin-top:8px;">
            <div class="flex-between" style="gap:10px; flex-wrap:wrap;">
              <div>
                <div style="font-weight:800;">${escapeHtml(grant.item_name || "Предмет")}</div>
                <div class="muted" style="font-size:0.8rem;">×${escapeHtml(String(grant.quantity || 1))} • ${escapeHtml(formatDateTime(grant.created_at))}</div>
              </div>
              <div class="muted" style="font-size:0.8rem;">${escapeHtml(grant.created_by_nickname || "ГМ")}</div>
            </div>
          </div>
        `).join("") : `<div class="muted">Выдач пока нет.</div>`}
      </div>
    </div>
  `;
}

function renderMasterRoomLssBridge(table) {
  const snapshot = getCurrentLssCharacterSnapshot();
  const currentMember = safeArray(table?.members).find((member) => String(member.user_id || "") === getCurrentUserId());
  const characterPool = getMasterRoomCharacterPool();
  const selectedPoolEntry = getMasterRoomSelectedCharacterPoolEntry();
  const selectorValue = String(MASTER_ROOM_STATE.selectedCharacterPoolValue || "lss-current").trim() || "lss-current";

  return `
    <div class="cabinet-block master-room-stage-panel">
      <div class="flex-between master-room-section-head">
        <div>
          <div class="muted master-room-section-kicker">LSS</div>
          <h4 class="master-room-section-title">Активный персонаж игрока</h4>
          <div class="muted master-room-command-copy">Можно взять текущий LSS или выбрать персонажа из аккаунт-пула и привязать его к столу без ручного ввода.</div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <span class="meta-item">${snapshot.name || selectedPoolEntry?.name || "LSS не выбран"}</span>
          ${snapshot.class_name ? `<span class="meta-item">${escapeHtml(snapshot.class_name)}</span>` : ""}
          <span class="meta-item">HP ${escapeHtml(String(snapshot.hp_current || 0))}/${escapeHtml(String(snapshot.hp_max || 0))}</span>
        </div>
      </div>
      <div class="profile-grid master-room-lss-grid">
        <div class="filter-group">
          <label>Выбор персонажа для стола</label>
          <select id="masterRoomCharacterPoolSelect">
            <option value="lss-current" ${selectorValue === "lss-current" ? "selected" : ""}>Текущий LSS${snapshot.name ? ` • ${escapeHtml(snapshot.name)}` : ""}</option>
            ${characterPool.map((entry) => `
              <option value="character:${escapeHtml(String(entry.id))}" ${selectorValue === `character:${entry.id}` ? "selected" : ""}>
                ${escapeHtml(entry.name)}${entry.class_name ? ` • ${escapeHtml(entry.class_name)}` : ""}${entry.level ? ` • lvl ${escapeHtml(String(entry.level))}` : ""}
              </option>
            `).join("")}
          </select>
        </div>
        <div class="cart-buttons master-room-lss-actions">
          <button class="btn btn-primary" type="button" id="masterRoomApplyCharacterPoolBtn" ${currentMember ? "" : "disabled"}>Привязать к столу</button>
        </div>
      </div>
      ${
        snapshot.name || selectedPoolEntry
          ? `
            <div class="profile-grid master-room-stats-grid">
              <div class="stat-box master-room-stat-card"><div class="muted">Имя</div><div class="master-room-stat-value">${escapeHtml(snapshot.name || selectedPoolEntry?.name || "—")}</div></div>
              <div class="stat-box master-room-stat-card"><div class="muted">Класс</div><div class="master-room-stat-value">${escapeHtml(snapshot.class_name || selectedPoolEntry?.class_name || "—")}</div></div>
              <div class="stat-box master-room-stat-card"><div class="muted">Уровень</div><div class="master-room-stat-value">${escapeHtml(String(snapshot.level || selectedPoolEntry?.level || 1))}</div></div>
              <div class="stat-box master-room-stat-card"><div class="muted">Инициатива</div><div class="master-room-stat-value">${escapeHtml(String(snapshot.initiative || 0))}</div></div>
            </div>
          `
          : `<div class="muted">Сначала открой вкладку LSS и загрузи персонажа. После этого здесь появится подтверждение привязки к столу.</div>`
      }
      ${currentMember ? `<div class="master-room-sheet-wrap">${renderMasterRoomCharacterSheet(currentMember)}</div>` : ""}
    </div>
  `;
}

function renderMasterRoomPartyOverview(table) {
  const members = safeArray(table?.members);
  const activeSheetId = String(MASTER_ROOM_STATE.activeSheetMemberId || members[0]?.id || "").trim();
  const activeSheetMember = members.find((member) => String(member.id || "") === activeSheetId) || members[0] || null;
  return `
    <div class="cabinet-block master-room-stage-panel master-room-party-shell">
      <div class="flex-between master-room-section-head">
        <div>
          <div class="muted master-room-section-kicker">Партия</div>
          <h4 class="master-room-section-title">Состав стола</h4>
          <div class="muted master-room-command-copy">Как в RPG-хабе: сразу видно кто за столом, кем играет и какую роль держит.</div>
        </div>
        <span class="meta-item">${members.length}</span>
      </div>
      <div class="profile-grid master-room-party-grid">
        ${members.map((member) => `
          <div class="stat-box master-room-party-card">
            <div class="flex-between master-room-party-card-head">
              <div>
                <div class="master-room-party-card-title">${escapeHtml(resolveMasterRoomCharacterName(member, member.display_name || member.nickname).value)}</div>
                <div class="muted master-room-party-card-subtitle">${escapeHtml(member.nickname || member.email || "Игрок")}</div>
              </div>
              <span class="quality-badge master-room-party-badge">${member.role_in_table === "gm" ? "GM" : "Player"}</span>
            </div>
            <div class="trader-meta master-room-party-meta">
              <span class="meta-item">${escapeHtml(masterRoomVisibilityLabel(member.visibility_preset))}</span>
              <span class="meta-item">${resolveMasterRoomCharacterName(member, member.display_name || member.nickname).source === "manual" ? "ручное имя" : "linked/LSS имя"}</span>
            </div>
            <div class="cart-buttons master-room-action-row">
              <button class="btn ${String(member.id || "") === String(activeSheetMember?.id || "") ? "active" : ""}" type="button" data-master-room-open-sheet="${escapeHtml(member.id)}">Открыть sheet</button>
            </div>
          </div>
        `).join("")}
      </div>
      ${activeSheetMember ? `<div class="master-room-sheet-wrap">${renderMasterRoomCharacterSheet(activeSheetMember)}</div>` : ""}
    </div>
  `;
}

function renderMasterRoomDiceDock(combat) {
  const dieButtons = ["d4", "d6", "d8", "d10", "d12", "d20", "d100"];
  const last = MASTER_ROOM_STATE.combatLastRoll || combat?.log?.slice?.(-1)?.find?.((entry) => entry?.type === "roll") || null;
  return `
    <div class="master-room-dice-dock master-room-stage-panel">
      <div class="cabinet-block master-room-dice-panel">
        <div class="flex-between master-room-dice-head">
          <div>
            <div class="master-room-dice-title">🎲 Кубы</div>
            <div class="muted master-room-dice-copy">быстрый боевой бросок</div>
          </div>
          <button class="btn btn-secondary master-room-compact-btn" type="button" id="masterRoomDiceToggleBtn">
            ${MASTER_ROOM_STATE.combatDiceOpen ? "Скрыть" : "Открыть"}
          </button>
        </div>
        ${
          MASTER_ROOM_STATE.combatDiceOpen
            ? `
              <div class="cart-buttons master-room-dice-actions">
                ${dieButtons.map((die) => `
                  <button class="btn ${MASTER_ROOM_STATE.combatDiceType === die ? "btn-primary" : "btn-secondary"} master-room-die-btn" type="button" data-master-room-roll-die="${die}">
                    ${die.toUpperCase()}
                  </button>
                `).join("")}
              </div>
              <div class="muted master-room-dice-last">
                ${last ? `Последний: <strong>${escapeHtml(String(last.dice || last.type || "").toUpperCase())}</strong> → <strong>${escapeHtml(String(last.roll_total || last.result || "—"))}</strong>` : "Выбери куб"}
              </div>
            `
            : ""
        }
      </div>
    </div>
  `;
}

function renderMasterRoomEnemyPanel(table) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  const query = String(MASTER_ROOM_STATE.enemyQuery || "").trim().toLowerCase();
  const catalog = safeArray(MASTER_ROOM_STATE.enemyCatalog).filter((entry) => {
    if (!query) return true;
    return [entry.title, entry.subtitle, entry.summary].join(" ").toLowerCase().includes(query);
  }).slice(0, 8);
  const enemies = combat.entries.filter((entry) => entry.entry_type === "enemy");

  return `
    <div class="cabinet-block master-room-stage-panel">
      <div class="flex-between" style="align-items:flex-start; gap:12px; flex-wrap:wrap; margin-bottom:10px;">
        <div>
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">Противники</div>
          <h4 style="margin:4px 0 6px;">Враги из энциклопедии или вручную</h4>
          <div class="muted" style="font-size:0.82rem;">Можно быстро добавить монстра из энциклопедии и сразу получить его боевые статы в журнале боя.</div>
        </div>
        <span class="meta-item">${enemies.length}</span>
      </div>
      <div class="profile-grid" style="grid-template-columns:minmax(260px,0.9fr) minmax(0,1.1fr); gap:12px;">
        <div>
          <div class="filter-group">
            <label>Найти монстра из энциклопедии</label>
            <input id="masterRoomEnemySearchInput" type="text" value="${escapeHtml(MASTER_ROOM_STATE.enemyQuery || "")}" placeholder="Гоблин, маг, дракон...">
          </div>
          <div style="margin-top:10px;">
            ${catalog.length ? catalog.map((entry) => `
              <div class="cabinet-block" style="padding:10px 12px; margin-top:8px;">
                <div class="flex-between" style="gap:10px; flex-wrap:wrap;">
                  <div>
                    <div style="font-weight:800;">${escapeHtml(entry.title)}</div>
                    <div class="muted" style="font-size:0.8rem;">HP ${escapeHtml(String(entry.hp))} • AC ${escapeHtml(String(entry.ac))} • Init ${escapeHtml(String(entry.initiative || 0))}</div>
                  </div>
                  <button class="btn btn-primary" type="button" data-master-room-add-enemy="${escapeHtml(entry.id)}">Добавить</button>
                </div>
              </div>
            `).join("") : `<div class="muted">Совпадений по энциклопедии нет.</div>`}
          </div>
        </div>
        <div>
          <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr)); gap:10px;">
            <div class="filter-group">
              <label>Имя вручную</label>
              <input id="masterRoomManualEnemyName" type="text" placeholder="Наёмник, культист, варг">
            </div>
            <div class="filter-group">
              <label>HP</label>
              <input id="masterRoomManualEnemyHp" type="number" min="1" step="1" value="10">
            </div>
            <div class="filter-group">
              <label>AC</label>
              <input id="masterRoomManualEnemyAc" type="number" min="0" step="1" value="10">
            </div>
            <div class="filter-group">
              <label>Init</label>
              <input id="masterRoomManualEnemyInit" type="number" step="1" value="0">
            </div>
          </div>
          <div class="cart-buttons" style="margin-top:10px;">
            <button class="btn" type="button" id="masterRoomAddManualEnemyBtn">Добавить вручную</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderMasterRoomInitiativeTrack(combat) {
  const entries = safeArray(combat?.entries);
  if (!entries.length) {
    return `
      <div class="master-room-initiative-track">
        <div class="muted master-room-combat-copy">Очередь хода появится после сборки боя.</div>
      </div>
    `;
  }

  return `
    <div class="master-room-initiative-track">
      <div class="master-room-initiative-grid">
        <div class="master-room-initiative-control">
          <div class="master-room-initiative-title">Инициатива</div>
          <label class="master-room-initiative-sort">
            <span>Сортировка:</span>
            <select aria-label="Сортировка инициативы">
              <option>Инициатива</option>
            </select>
          </label>
        </div>
        <span class="master-room-initiative-arrow" aria-hidden="true">‹‹</span>
        <div>
          <div class="master-room-initiative-row">
            ${entries.map((entry, index) => {
              const active = index === combat.turn_index;
              const next = index === ((combat.turn_index + 1) % Math.max(entries.length, 1)) && !active;
              const portrait = entry.portrait_url
                ? `<img src="${escapeHtml(entry.portrait_url)}" alt="${escapeHtml(entry.name)}" class="master-room-initiative-avatar">`
                : `<span class="master-room-initiative-avatar master-room-initiative-avatar-fallback ${entry.entry_type === "enemy" ? "master-room-initiative-avatar-enemy" : "master-room-initiative-avatar-ally"}"><span>${escapeHtml((entry.name || "?").slice(0, 1).toUpperCase())}</span></span>`;
              return `
                <button
                  class="master-room-initiative-chip ${active ? "master-room-initiative-chip-active" : ""} ${next ? "master-room-initiative-chip-next" : ""} ${entry.entry_type === "enemy" ? "master-room-initiative-chip-enemy" : ""}"
                  type="button"
                  data-master-room-focus-turn="${escapeHtml(String(index))}"
                >
                  ${active ? `<span class="master-room-initiative-caret"></span>` : ""}
                  <span class="master-room-initiative-status">${entry.entry_type === "enemy" ? "✦" : "◆"}</span>
                  ${portrait}
                  <span class="master-room-initiative-score">${escapeHtml(String(entry.initiative || 0))}</span>
                  <span class="master-room-initiative-chip-body">
                    <strong>${escapeHtml(entry.name)}</strong>
                  </span>
                </button>
              `;
            }).join("")}
          </div>
        </div>
        <span class="master-room-initiative-arrow" aria-hidden="true">››</span>
      </div>
      <div class="master-room-initiative-now">
        <span></span>
        <div>Ход: <strong>${escapeHtml((combat.entries[combat.turn_index]?.name || "не выбран"))}</strong></div>
        <span></span>
      </div>
    </div>
  `;
}

function renderMasterRoomCombatLogPanel(combat) {
  const entries = safeArray(combat?.log).filter((entry) => isMasterRoomCombatLogEntryVisible(
    entry,
    MASTER_ROOM_STATE.combatLogFilter,
    MASTER_ROOM_STATE.combatHideSecondary
  ));
  if (!entries.length) {
    return `<div class="muted">Под выбранный фильтр пока нет событий.</div>`;
  }
  const ordered = entries.slice().reverse();
  return ordered.map((entry, index) => {
    const tone = getMasterRoomCombatLogTone(entry);
    const bucket = getMasterRoomCombatLogFilterBucket(entry);
    const outcome = getMasterRoomCombatOutcomeLabel(entry);
    const headline = getMasterRoomCombatLogHeadline(entry);
    const verb = getMasterRoomCombatLogVerb(entry);
    const label = String(entry?.event_type || entry?.type || "note").trim();
    const previousEntry = ordered[index - 1] || null;
    const roundChanged = !previousEntry || Number(previousEntry?.round || 0) !== Number(entry?.round || 0);
    const isTurnMarker = String(entry?.event_type || entry?.type || "").trim().toLowerCase() === "turn";
    const isRoundMarker = String(entry?.event_type || entry?.type || "").trim().toLowerCase() === "round";
    return `
      ${roundChanged ? `<div class="master-room-combat-log-divider"><span>Раунд ${escapeHtml(String(entry.round || 1))}</span></div>` : ""}
      ${isTurnMarker ? `<div class="master-room-combat-log-turn-divider"><span>Ход: ${escapeHtml(entry.actor_name || "Участник")}</span></div>` : ""}
      ${isRoundMarker ? "" : ""}
      <div class="master-room-combat-log-entry master-room-combat-log-entry-${escapeHtml(tone)} ${bucket === "system" ? "master-room-combat-log-entry-systemline" : ""}">
        <div class="master-room-combat-log-avatar">
          ${getMasterRoomCombatLogAvatarMarkup(entry, combat)}
        </div>
        <div class="master-room-combat-log-action-icon master-room-combat-log-action-icon-${escapeHtml(tone)}">
          ${escapeHtml(getMasterRoomCombatEventIcon(entry))}
        </div>
        <div class="master-room-combat-log-main">
          <div class="master-room-combat-log-rail">
            <div class="master-room-combat-log-actor">
              <strong>${escapeHtml(entry.actor_name || "Система")}</strong>
              <small>${escapeHtml(verb)}</small>
            </div>
            <div class="master-room-combat-log-arrow">→</div>
            <div class="master-room-combat-log-target-portrait">
              ${getMasterRoomCombatLogTargetMarkup(entry, combat)}
            </div>
            <div class="master-room-combat-log-target">
              ${entry.target_name ? `<strong>${escapeHtml(entry.target_name)}</strong>` : `<strong>Сцена</strong>`}
              <small>${escapeHtml(label)}</small>
            </div>
            ${outcome ? `<div class="master-room-combat-log-outcome master-room-combat-log-outcome-${escapeHtml(getMasterRoomCombatOutcomeClass(entry))}">${escapeHtml(outcome)}</div>` : ""}
            <div class="master-room-combat-log-meta">
              ${entry.dice ? `<span class="master-room-combat-log-dice">${escapeHtml(entry.dice.toUpperCase())}${entry.roll_total ? ` • ${escapeHtml(String(entry.roll_total))}` : ""}</span>` : ""}
              <span class="master-room-combat-log-time">R${escapeHtml(String(entry.round || 1))} • ${escapeHtml(formatDateTime(entry.created_at))}</span>
            </div>
          </div>
          <div class="master-room-combat-log-text">${escapeHtml(headline)}</div>
          <div class="master-room-combat-log-tags">
            <span class="meta-item">${escapeHtml(label)}</span>
            ${entry.reason ? `<span class="meta-item">${escapeHtml(entry.reason)}</span>` : ""}
            ${entry.damage ? `<span class="meta-item">${escapeHtml(String(entry.damage))}${entry.damage_type ? ` ${escapeHtml(entry.damage_type)}` : ""}</span>` : ""}
          </div>
        </div>
      </div>
    `;
  }).join("");
}

function renderMasterRoomDiceLogPanel(combat) {
  const entries = safeArray(combat?.log).filter((entry) => ["roll", "save", "attack"].includes(String(entry?.event_type || entry?.type || "").trim().toLowerCase()));
  if (!entries.length) {
    return `<div class="muted">Dice log пока пуст.</div>`;
  }
  return entries.slice().reverse().slice(0, 6).map((entry) => `
    <div class="master-room-dice-log-entry">
      <div class="master-room-dice-log-head">
        <strong>${escapeHtml(entry.actor_name || "Система")}</strong>
        <span class="master-room-combat-log-time">${escapeHtml(formatDateTime(entry.created_at))}</span>
      </div>
      <div class="master-room-dice-result-line">
        <span class="meta-item">${escapeHtml((entry.dice || entry.event_type || "roll").toUpperCase())}</span>
        <strong>${escapeHtml(String(entry.roll_total || 0))}</strong>
        <span class="muted">${escapeHtml(entry.modifier >= 0 ? `+${entry.modifier}` : String(entry.modifier || 0))}</span>
      </div>
      <div class="muted master-room-command-copy master-room-focus-copy">${escapeHtml(entry.text || entry.reason || "Бросок")}</div>
    </div>
  `).join("");
}

function renderMasterRoomLastRollDice(lastRoll) {
  const total = safeNumber(lastRoll?.roll_total || lastRoll?.result, 0);
  const dice = String(lastRoll?.dice || lastRoll?.event_type || "d20").trim();
  const values = total
    ? [Math.max(1, Math.floor(total / 2)), Math.max(1, total - Math.floor(total / 2))]
    : [0, 0, 0];
  return `
    <div class="master-room-last-roll-dice-row">
      <span class="master-room-last-roll-dice-label">${escapeHtml(dice)}</span>
      ${values.slice(0, 3).map((value) => `<span class="master-room-last-roll-poly">${escapeHtml(String(value || "—"))}</span>`).join("")}
      <span class="master-room-last-roll-equals">=</span>
    </div>
  `;
}

function getMasterRoomCombatantHealthClass(entry) {
  const max = Math.max(1, safeNumber(entry?.hp_max, 1));
  const current = Math.max(0, safeNumber(entry?.hp_current, 0));
  const ratio = current / max;
  if (ratio <= 0.25) return "danger";
  if (ratio <= 0.55) return "warn";
  return "ok";
}

function renderMasterRoomCombatantSummary(entry, table, currentTurn, canManage) {
  const isCurrentTurn = currentTurn && String(currentTurn.entry_id || "") === String(entry.entry_id || "");
  const linkedMember = entry.entry_type === "enemy" ? null : getMasterRoomMemberById(table, entry.membership_id);
  const resolvedName = entry.entry_type === "enemy"
    ? { value: entry.name, source: "enemy" }
    : resolveMasterRoomCharacterName(linkedMember, entry.name);
  const healthClass = getMasterRoomCombatantHealthClass(entry);
  const hpLabel = canManage || entry.entry_type !== "enemy"
    ? `${entry.hp_current}/${entry.hp_max}`
    : "hidden";

  return `
    <div class="master-room-combatant-row ${entry.entry_type === "enemy" ? "master-room-combatant-row-enemy" : ""} ${isCurrentTurn ? "master-room-combatant-row-active" : ""}">
      <div class="master-room-combatant-portrait">
        ${getMasterRoomCombatEntryPortraitMarkup(entry, resolvedName.value)}
      </div>
      <div class="master-room-combatant-row-main">
        <div class="master-room-combatant-row-title">${escapeHtml(resolvedName.value || entry.name || "Участник")}</div>
        <div class="master-room-combatant-row-subtitle">
          ${entry.entry_type === "enemy" ? escapeHtml(entry.source || "enemy") : escapeHtml(linkedMember?.nickname || "party")}
          ${isCurrentTurn ? " • ходит" : ""}
        </div>
      </div>
      <div class="master-room-combatant-row-stats">
        <span class="master-room-combatant-hp master-room-combatant-hp-${healthClass}">HP ${escapeHtml(String(hpLabel))}</span>
        <span>AC ${canManage || entry.entry_type !== "enemy" ? escapeHtml(String(entry.ac)) : "?"}</span>
        <span>Init ${escapeHtml(String(entry.initiative))}</span>
      </div>
    </div>
  `;
}

function renderMasterRoomBattlePanel(table) {
  const combat = normalizeMasterRoomCombat(table?.combat);
  const canManage = canManageMasterRoomTable(table);
  const currentTurn = combat.entries[combat.turn_index] || null;
  const currentUserId = getCurrentUserId();
  const lss = getCurrentLssCharacterSnapshot();
  const members = combat.entries.filter((entry) => entry.entry_type !== "enemy");
  const enemies = combat.entries.filter((entry) => entry.entry_type === "enemy");
  const currentMembership = getMasterRoomCurrentMembership(table);
  const nextTurn = combat.entries[(combat.turn_index + 1) % Math.max(combat.entries.length, 1)] || null;
  const visibleLogCount = safeArray(combat.log).filter((entry) => isMasterRoomCombatLogEntryVisible(
    entry,
    MASTER_ROOM_STATE.combatLogFilter,
    MASTER_ROOM_STATE.combatHideSecondary
  )).length;
  const lastRoll = MASTER_ROOM_STATE.combatLastRoll || safeArray(combat.log).slice().reverse().find((entry) => ["roll", "attack", "save"].includes(String(entry?.event_type || entry?.type || "").trim().toLowerCase())) || null;

  return `
    <div class="cabinet-block master-room-stage-panel master-room-battle-stage master-room-battle-shell master-room-battle-shell-game">
      <div class="flex-between master-room-section-head master-room-combat-hud">
        <div>
          <div class="muted master-room-section-kicker">Бой</div>
          <h4 class="master-room-section-title">Тактический режим стола</h4>
          <div class="muted master-room-command-copy">Главный слой: текущий ход, инициатива, лента событий и доступные действия.</div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <span class="meta-item">${combat.active ? "Бой активен" : "Подготовка"}</span>
          <span class="meta-item">Раунд ${escapeHtml(String(combat.round))}</span>
          <span class="meta-item">Ход: ${escapeHtml(currentTurn?.name || "—")}</span>
          <span class="meta-item">Дальше: ${escapeHtml(nextTurn?.name || "—")}</span>
          <button class="btn btn-secondary master-room-compact-btn" type="button" id="masterRoomCombatLogToggleBtn">
            ${MASTER_ROOM_STATE.combatLogOpen ? "Скрыть лог" : "Показать лог"}
          </button>
        </div>
      </div>

      <div class="master-room-battle-gap">
        ${renderMasterRoomInitiativeTrack(combat)}
      </div>

      <div class="profile-grid master-room-battle-grid master-room-battle-grid-shell">
        <div class="cabinet-block master-room-journal-shell master-room-battle-card">
          <div class="flex-between master-room-section-head">
            <div>
              <div class="muted master-room-section-kicker">Combat log</div>
              <h5 class="master-room-section-title">Лента событий боя</h5>
              <div class="muted master-room-command-copy">Текущие действия, броски, эффекты и смена фаз собираются в одну боевую ленту.</div>
            </div>
            <div class="trader-meta cabinet-header-meta">
              <span class="meta-item">${escapeHtml(String(visibleLogCount))} событий</span>
              <button class="btn btn-secondary master-room-compact-btn" type="button" data-master-room-combat-secondary-toggle="1">
                ${MASTER_ROOM_STATE.combatHideSecondary ? "Показать системные" : "Скрыть вторичное"}
              </button>
            </div>
          </div>
          <div class="account-hub-tab-row master-room-log-filter-row master-room-log-filter-shell">
            ${[
              ["all", "Все"],
              ["combat", "Бой"],
              ["dice", "Кубы"],
              ["effect", "Эффекты"],
              ["system", "Система"],
            ].map(([value, label]) => `
              <button class="btn ${MASTER_ROOM_STATE.combatLogFilter === value ? "active" : ""}" type="button" data-master-room-combat-filter="${escapeHtml(value)}">${escapeHtml(label)}</button>
            `).join("")}
          </div>
          ${
            MASTER_ROOM_STATE.combatLogOpen
              ? `<div class="master-room-combat-log master-room-combat-log-immersive">${renderMasterRoomCombatLogPanel(combat)}</div>`
              : `<div class="master-room-journal-empty">Журнал свернут. Открой лог, чтобы видеть последовательность боя.</div>`
          }
        </div>

        <div class="master-room-tactical-stack">
          <div class="cabinet-block master-room-tactical-card master-room-battle-card">
            <div class="master-room-panel-kicker">Раунд</div>
            <div class="master-room-round-card">
              <div class="master-room-round-orb">${escapeHtml(String(combat.round))}</div>
              <div class="master-room-round-infinity">/ ∞</div>
              <button class="btn master-room-round-next-btn" type="button" id="masterRoomCombatNextTurnQuickBtn" ${combat.entries.length ? "" : "disabled"}>↻ Следующий раунд</button>
            </div>
            <div class="master-room-round-meta">
              <span>Ходит: <strong>${escapeHtml(currentTurn?.name || "—")}</strong></span>
              <span>Союзники: <strong>${escapeHtml(String(members.length))}</strong></span>
              <span>Противники: <strong>${escapeHtml(String(enemies.length))}</strong></span>
            </div>
          </div>

          <div class="cabinet-block master-room-tactical-card master-room-battle-card">
            <div class="master-room-panel-kicker">Окружение</div>
            <div class="master-room-environment-list">
              <div class="master-room-environment-item">Локация: <strong>${escapeHtml(table?.title || "Сцена стола")}</strong></div>
              <div class="master-room-environment-item">Свет: <strong>${combat.active ? "Активная сцена" : "Подготовка к бою"}</strong></div>
              <div class="master-room-environment-item">Следом: <strong>${escapeHtml(nextTurn?.name || "ожидает выбора")}</strong></div>
              <div class="master-room-environment-item">Фаза: <strong>${escapeHtml(combat.active ? "боевой режим" : "лобби/сборка")}</strong></div>
            </div>
          </div>

          <div class="cabinet-block master-room-tactical-card master-room-battle-card">
            <div class="master-room-panel-kicker">Быстрые действия ${canManage ? "(GM)" : ""}</div>
            <div class="master-room-quick-actions-grid">
              <button class="btn btn-secondary" type="button" data-master-room-combat-quick-event="damage">⚔ Урон</button>
              <button class="btn btn-secondary" type="button" data-master-room-combat-quick-event="heal">✚ Исцеление</button>
              <button class="btn btn-secondary" type="button" data-master-room-combat-quick-event="effect">✦ Состояние</button>
              <button class="btn btn-secondary" type="button" data-master-room-combat-quick-event="save">🛡 Спасбросок</button>
              <button class="btn btn-secondary" type="button" data-master-room-combat-quick-event="roll">◇ Заметка</button>
              <button class="btn btn-secondary" type="button" data-master-room-combat-secondary-toggle="1">☰ Системные</button>
            </div>
          </div>

          <div class="cabinet-block master-room-tactical-card master-room-battle-card">
            <div class="flex-between master-room-dice-log-head master-room-dice-log-head-gap">
              <div>
                <div class="master-room-panel-kicker">Состав сцены</div>
                <div class="muted master-room-command-copy">${escapeHtml(String(combat.entries.length))} боевых позиций</div>
              </div>
            </div>
            <div class="master-room-combatants-compact-list">
              ${combat.entries.length
                ? combat.entries.map((entry) => renderMasterRoomCombatantSummary(entry, table, currentTurn, canManage)).join("")
                : `<div class="muted master-room-command-copy">Боевые позиции появятся после сборки боя.</div>`}
            </div>
          </div>

          <div class="cabinet-block master-room-tactical-card master-room-battle-card">
            <div class="flex-between master-room-dice-log-head master-room-dice-log-head-gap">
              <div>
                <div class="master-room-panel-kicker">Последний бросок</div>
                <div class="muted master-room-command-copy">Последняя механическая развязка сцены</div>
              </div>
            </div>
            <div class="master-room-last-roll-card">
              ${renderMasterRoomLastRollDice(lastRoll)}
              <div class="master-room-last-roll-total">${escapeHtml(String(lastRoll?.roll_total || lastRoll?.result || "—"))}</div>
              <div class="master-room-last-roll-note">${escapeHtml(lastRoll?.text || lastRoll?.reason || "Бросков пока нет")}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="master-room-battle-lower-grid">
        <details class="cabinet-block master-room-roster-shell master-room-battle-card master-room-roster-workspace master-room-combat-controls-panel master-room-combat-drawer">
          <summary class="master-room-combat-drawer-summary">
            <div>
              <div class="muted master-room-section-kicker">${canManage ? "Roster / GM controls" : "Roster"}</div>
              <h5 class="master-room-section-title">Боевые позиции</h5>
              <div class="muted master-room-command-copy">Состав сцены, текущий ход и видимые статы остаются частью виртуального стола.</div>
            </div>
            <div class="trader-meta cabinet-header-meta">
              <span class="meta-item">${escapeHtml(String(combat.entries.length))} в сцене</span>
              <span class="meta-item">Ход: ${escapeHtml(currentTurn?.name || "—")}</span>
              <span class="meta-item">Открыть</span>
            </div>
          </summary>

          ${
            canManage
              ? `
                <div class="cabinet-block master-room-phase-controls">
                  <div class="flex-between master-room-section-head">
                    <div>
                      <div class="muted master-room-section-kicker">Combat phase</div>
                      <h5 class="master-room-section-title">Фаза боя</h5>
                    </div>
                    <button class="btn btn-primary" type="button" id="masterRoomCombatBootstrapBtn">Собрать бой из стола</button>
                  </div>
                  <div class="profile-grid master-room-combat-toolbar master-room-form-grid-compact">
                    <div class="filter-group">
                      <label>Раунд</label>
                      <input id="masterRoomCombatRound" type="number" min="1" step="1" value="${escapeHtml(String(combat.round || 1))}">
                    </div>
                    <div class="filter-group">
                      <label>Текущий ход</label>
                      <select id="masterRoomCombatTurnIndex">
                        ${combat.entries.length
                          ? combat.entries.map((entry, index) => `
                              <option value="${escapeHtml(String(index))}" ${index === combat.turn_index ? "selected" : ""}>
                                ${escapeHtml(entry.name)}${entry.initiative ? ` • init ${escapeHtml(String(entry.initiative))}` : ""}
                              </option>
                            `).join("")
                          : `<option value="0">Нет боевых позиций</option>`}
                      </select>
                    </div>
                    <div class="filter-group">
                      <label>Статус</label>
                      <select id="masterRoomCombatActiveState">
                        <option value="inactive" ${combat.active ? "" : "selected"}>Подготовка</option>
                        <option value="active" ${combat.active ? "selected" : ""}>Активный бой</option>
                      </select>
                    </div>
                  </div>
                  <div class="cart-buttons master-room-action-row master-room-wrap-actions">
                    <button class="btn" type="button" id="masterRoomCombatSaveStateBtn">Сохранить фазу боя</button>
                    <button class="btn" type="button" id="masterRoomCombatNextTurnBtn" ${combat.entries.length ? "" : "disabled"}>Следующий ход</button>
                  </div>
                </div>
              `
              : `<div class="master-room-roster-player-note">Ты видишь боевые позиции в рамках раскрытого слоя стола. GM-only параметры противников остаются скрытыми.</div>`
          }

          <div class="master-room-battle-columns master-room-roster-columns">
            <div class="master-room-roster-column">
              <div class="muted master-room-column-kicker">Партия</div>
              ${members.length ? members.map((entry) => {
                const isCurrentTurn = currentTurn && String(currentTurn.entry_id || "") === String(entry.entry_id || "");
                const linkedMember = getMasterRoomMemberById(table, entry.membership_id);
                const canUseLss = String(linkedMember?.user_id || "") === currentUserId && lss.name;
                const resolvedName = resolveMasterRoomCharacterName(linkedMember, entry.name);
                return `
                  <div class="cabinet-block master-room-combatant-card ${isCurrentTurn ? "master-room-combatant-card-active" : ""} master-room-combatant-shell">
                    <div class="flex-between master-room-section-head">
                      <div>
                        <div class="master-room-combatant-title">${escapeHtml(resolvedName.value || entry.name || linkedMember?.nickname || "Участник")}</div>
                        <div class="muted master-room-combatant-copy">
                          ${escapeHtml(linkedMember?.nickname || "участник")} • ${escapeHtml(entry.role_in_table === "gm" ? "ГМ" : "Игрок")}
                          ${isCurrentTurn ? " • сейчас ход" : ""}
                        </div>
                      </div>
                      <div class="trader-meta cabinet-header-meta">
                        <span class="meta-item">HP ${escapeHtml(String(entry.hp_current))}/${escapeHtml(String(entry.hp_max))}</span>
                        <span class="meta-item">AC ${escapeHtml(String(entry.ac))}</span>
                        <span class="meta-item">Init ${escapeHtml(String(entry.initiative))}</span>
                        <span class="meta-item">${escapeHtml(masterRoomVisibilityLabel(linkedMember?.visibility_preset))}</span>
                      </div>
                    </div>
                    ${
                      canManage
                        ? `
                          <div class="profile-grid master-room-stats-grid">
                            <div class="filter-group">
                              <label>Имя</label>
                              <input id="masterRoomCombatName-${escapeHtml(entry.entry_id)}" type="text" value="${escapeHtml(entry.name)}">
                            </div>
                            <div class="filter-group">
                              <label>HP сейчас</label>
                              <input id="masterRoomCombatHpCurrent-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.hp_current))}">
                            </div>
                            <div class="filter-group">
                              <label>HP макс</label>
                              <input id="masterRoomCombatHpMax-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.hp_max))}">
                            </div>
                            <div class="filter-group">
                              <label>AC</label>
                              <input id="masterRoomCombatAc-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.ac))}">
                            </div>
                            <div class="filter-group">
                              <label>Init</label>
                              <input id="masterRoomCombatInit-${escapeHtml(entry.entry_id)}" type="number" step="1" value="${escapeHtml(String(entry.initiative))}">
                            </div>
                            <div class="filter-group">
                              <label>Статус</label>
                              <input id="masterRoomCombatStatus-${escapeHtml(entry.entry_id)}" type="text" value="${escapeHtml(entry.status || "")}" placeholder="ready / down / hidden">
                            </div>
                          </div>
                          <div class="cart-buttons master-room-action-row master-room-wrap-actions">
                            <button class="btn btn-primary" type="button" data-master-room-combat-save="${escapeHtml(entry.entry_id)}">Сохранить</button>
                            <input id="masterRoomCombatDelta-${escapeHtml(entry.entry_id)}" class="master-room-delta-input" type="number" min="1" step="1" value="1">
                            <button class="btn btn-danger" type="button" data-master-room-combat-damage="${escapeHtml(entry.entry_id)}">Урон</button>
                            <button class="btn" type="button" data-master-room-combat-heal="${escapeHtml(entry.entry_id)}">Лечение</button>
                            ${canUseLss ? `<button class="btn" type="button" data-master-room-combat-use-lss="${escapeHtml(entry.entry_id)}">Взять статы из LSS</button>` : ""}
                          </div>
                        `
                        : `<div class="muted master-room-command-copy">${escapeHtml(`Персонаж за столом: ${resolvedName.source === "manual" ? "ручное имя стола" : "linked имя персонажа"} • статус ${entry.status || "ready"}`)}</div>`
                    }
                  </div>
                `;
              }).join("") : `<div class="muted">Партия ещё не собрана в бою.</div>`}
            </div>

            <div class="master-room-roster-column">
              <div class="muted master-room-column-kicker">Противники</div>
              ${enemies.length ? enemies.map((entry) => {
                const isCurrentTurn = currentTurn && String(currentTurn.entry_id || "") === String(entry.entry_id || "");
                return `
                  <div class="cabinet-block master-room-combatant-card master-room-combatant-card-enemy ${isCurrentTurn ? "master-room-combatant-card-active" : ""} master-room-combatant-shell">
                    <div class="flex-between master-room-section-head">
                      <div>
                        <div class="master-room-combatant-title">${escapeHtml(entry.name)}</div>
                        <div class="muted master-room-combatant-copy">${escapeHtml(entry.source || "enemy")} ${entry.enemy_ref ? `• ${escapeHtml(entry.enemy_ref)}` : ""}${isCurrentTurn ? " • сейчас ход" : ""}</div>
                      </div>
                      <div class="trader-meta cabinet-header-meta">
                        <span class="meta-item">${canManage ? `HP ${escapeHtml(String(entry.hp_current))}/${escapeHtml(String(entry.hp_max))}` : "HP hidden"}</span>
                        <span class="meta-item">${canManage ? `AC ${escapeHtml(String(entry.ac))}` : "AC hidden"}</span>
                        <span class="meta-item">Init ${escapeHtml(String(entry.initiative))}</span>
                      </div>
                    </div>
                    ${
                      canManage
                        ? `
                          <div class="profile-grid master-room-stats-grid">
                            <div class="filter-group">
                              <label>Имя</label>
                              <input id="masterRoomCombatName-${escapeHtml(entry.entry_id)}" type="text" value="${escapeHtml(entry.name)}">
                            </div>
                            <div class="filter-group">
                              <label>HP сейчас</label>
                              <input id="masterRoomCombatHpCurrent-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.hp_current))}">
                            </div>
                            <div class="filter-group">
                              <label>HP макс</label>
                              <input id="masterRoomCombatHpMax-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.hp_max))}">
                            </div>
                            <div class="filter-group">
                              <label>AC</label>
                              <input id="masterRoomCombatAc-${escapeHtml(entry.entry_id)}" type="number" min="0" step="1" value="${escapeHtml(String(entry.ac))}">
                            </div>
                            <div class="filter-group">
                              <label>Init</label>
                              <input id="masterRoomCombatInit-${escapeHtml(entry.entry_id)}" type="number" step="1" value="${escapeHtml(String(entry.initiative))}">
                            </div>
                            <div class="filter-group">
                              <label>Статус</label>
                              <input id="masterRoomCombatStatus-${escapeHtml(entry.entry_id)}" type="text" value="${escapeHtml(entry.status || "")}" placeholder="hostile / down / hidden">
                            </div>
                          </div>
                          <div class="cart-buttons master-room-action-row master-room-wrap-actions">
                            <button class="btn btn-primary" type="button" data-master-room-combat-save="${escapeHtml(entry.entry_id)}">Сохранить</button>
                            <input id="masterRoomCombatDelta-${escapeHtml(entry.entry_id)}" class="master-room-delta-input" type="number" min="1" step="1" value="1">
                            <button class="btn btn-danger" type="button" data-master-room-combat-damage="${escapeHtml(entry.entry_id)}">Урон</button>
                            <button class="btn" type="button" data-master-room-combat-heal="${escapeHtml(entry.entry_id)}">Лечение</button>
                            <button class="btn btn-danger" type="button" data-master-room-combat-remove="${escapeHtml(entry.entry_id)}">Убрать</button>
                          </div>
                        `
                        : `<div class="muted master-room-command-copy">Игрок видит тип события, очередь хода и логику боя, но без точных GM-only статов врага.</div>`
                    }
                    ${entry.attacks?.length ? `<div class="trader-meta master-room-party-meta">${entry.attacks.slice(0, 3).map((attack, attackIndex) => `<button class="btn" type="button" data-master-room-combat-attack="${escapeHtml(entry.entry_id)}" data-master-room-combat-attack-name="${escapeHtml(attack.name || `Атака ${attackIndex + 1}`)}">${escapeHtml(attack.name || `Атака ${attackIndex + 1}`)}</button>`).join("")}</div>` : ""}
                    ${
                      entry.spells?.length
                        ? `<div class="trader-meta master-room-party-meta">${entry.spells.slice(0, 3).map((spell, spellIndex) => `<button class="btn btn-secondary" type="button" data-master-room-combat-attack="${escapeHtml(entry.entry_id)}" data-master-room-combat-attack-name="${escapeHtml(spell.name || `Заклинание ${spellIndex + 1}`)}">${escapeHtml(spell.name || `Заклинание ${spellIndex + 1}`)}</button>`).join("")}</div>`
                        : ""
                    }
                  </div>
                `;
              }).join("") : `<div class="muted">Противники ещё не добавлены.</div>`}
            </div>
          </div>
        </details>

        <section class="cabinet-block master-room-action-console master-room-action-console-panel master-room-action-console-workspace">
          <div class="flex-between master-room-section-head master-room-section-head-tight">
            <div>
              <div class="muted master-room-section-kicker">Action console</div>
              <h5 class="master-room-action-console-title">Dice / действие / заклинание</h5>
            </div>
            <span class="meta-item">${escapeHtml(MASTER_ROOM_STATE.combatEventType || "roll")}</span>
          </div>
          <div class="profile-grid master-room-action-console-grid">
            <div class="filter-group">
              <label>Кто бросает</label>
              <select id="masterRoomCombatRollActor">
                <option value="">Система / вручную</option>
                ${combat.entries
                  .filter((entry) => canManage || String(entry.membership_id || "") === String(currentMembership?.id || ""))
                  .map((entry) => `
                  <option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}</option>
                `).join("")}
              </select>
            </div>
            <div class="filter-group">
              <label>Тип события</label>
              <select id="masterRoomCombatEventType">
                ${["roll", "attack", "damage", "heal", "save", "effect"].map((type) => `
                  <option value="${escapeHtml(type)}" ${MASTER_ROOM_STATE.combatEventType === type ? "selected" : ""}>${escapeHtml(type)}</option>
                `).join("")}
              </select>
            </div>
            <div class="filter-group">
              <label>Куб</label>
              <input id="masterRoomCombatRollDice" type="text" value="d20" placeholder="d20 / 2d6">
            </div>
            <div class="filter-group">
              <label>Модификатор</label>
              <input id="masterRoomCombatRollModifier" type="number" step="1" value="0">
            </div>
            <div class="filter-group">
              <label>Цель</label>
              <select id="masterRoomCombatTarget">
                <option value="">Без цели</option>
                ${combat.entries.map((entry) => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}</option>`).join("")}
              </select>
            </div>
            <div class="filter-group">
              <label>Эффект / урон</label>
              <input id="masterRoomCombatDamage" type="number" min="0" step="1" value="0">
            </div>
            <div class="filter-group master-room-action-console-reason">
              <label>Причина / заклинание</label>
              <input id="masterRoomCombatRollReason" type="text" placeholder="Fire Bolt, атака, спасбросок, урон от ловушки...">
            </div>
          </div>
          <div class="cart-buttons master-room-action-row">
            <button class="btn btn-primary" type="button" id="masterRoomCombatRollBtn">Бросить</button>
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderMasterRoom() {
  const container = getEl("cabinet-masterroom");
  if (!container) return;

  ensureMasterRoomDefaults();

  const active = getMasterRoomActiveTable();
  const canManageActive = canManageMasterRoomTable(active);
  const createOpen = Boolean(MASTER_ROOM_STATE.createOpen);
  const createDraft = getMasterRoomCreateDraft();
  const globalGmMode = hasGlobalGmMode();
  const activeMembers = safeArray(active?.members);
  const activeGm = activeMembers.find((member) => member.role_in_table === "gm") || activeMembers[0] || null;
  const activeGmName = resolveMasterRoomCharacterName(activeGm, activeGm?.display_name || activeGm?.nickname || "GM");
  const activeGmPortrait = getMasterRoomMemberPortrait(activeGm);
  const heroOwnerName = active ? activeGmName.value : (globalGmMode ? "GM layer" : "Player layer");
  const heroOwnerInitial = (heroOwnerName || "T").slice(0, 1).toUpperCase();
  const activeCombat = active?.combat && typeof active.combat === "object" ? active.combat : null;
  const battleFocus = Boolean(activeCombat?.active && safeArray(activeCombat.entries).length);
  if (!battleFocus) {
    MASTER_ROOM_STATE.stageMode = normalizeMasterRoomStageMode(MASTER_ROOM_STATE.stageMode, canManageActive);
  }
  document.body?.classList.toggle("cabinet-masterroom-battle-focus", battleFocus);

  const tablesHtml = MASTER_ROOM_STATE.tables.length
    ? MASTER_ROOM_STATE.tables.map((table) => `
      <div class="cabinet-block master-room-table-card ${table.id === MASTER_ROOM_STATE.activeTableId ? "master-room-table-card-active" : ""}">
        <div class="master-room-table-card-head">
          <div class="master-room-table-card-copy">
            <div class="master-room-table-card-title">${escapeHtml(table.title)}</div>
            <div class="muted master-room-table-card-meta">token: ${escapeHtml(table.token)} • участников: ${safeArray(table.members).length}</div>
          </div>
          <div class="cart-buttons master-room-table-card-actions">
            <button class="btn ${table.id === MASTER_ROOM_STATE.activeTableId ? "active" : ""}" type="button" data-master-room-open="${escapeHtml(table.id)}">Открыть</button>
            ${canManageMasterRoomTable(table) ? `<button class="btn btn-danger" type="button" data-master-room-delete="${escapeHtml(table.id)}">Удалить</button>` : ""}
          </div>
        </div>
      </div>
    `).join("")
    : `<div class="cabinet-block"><p>Столов пока нет. Добавь новый через верхнюю панель.</p></div>`;

  container.innerHTML = `
    <div class="master-room-mode-shell ${battleFocus ? "master-room-mode-shell-battle" : ""} ${MASTER_ROOM_STATE.railCollapsed ? "master-room-rail-collapsed" : ""}" data-cabinet-anchor="top">
      <div class="master-room-shell">
        <aside class="master-room-sidebar" data-cabinet-anchor="rail">
          ${MASTER_ROOM_STATE.railCollapsed ? renderMasterRoomCollapsedRail(active, canManageActive) : `
          <div class="cabinet-block master-room-sidebar-panel master-room-rail-panel">
            <div class="master-room-rail-head">
              <div>
                <div class="master-room-sidebar-topline">VIRTUAL TABLE</div>
                <div class="muted master-room-section-kicker">Table rail</div>
                <h4 class="master-room-section-title">Столы и сцены</h4>
              </div>
              <button class="btn master-room-rail-toggle-btn" type="button" data-master-room-toggle-ui="rail" title="Свернуть шторку" aria-label="Свернуть шторку">Скрыть</button>
            </div>
            <div class="master-room-sidebar-copy">
              Столы кампании, состав партии и состояние текущей сцены.
            </div>
            <div class="cart-buttons master-room-sidebar-actions">
              <button class="btn" type="button" id="masterRoomReloadBtn">Обновить</button>
            </div>
            ${renderMasterRoomSidebarPreview(active)}
            <div class="master-room-table-rail">
              ${tablesHtml}
            </div>
          </div>
          <div class="cabinet-block master-room-sidebar-panel master-room-sidebar-status">
            <div class="master-room-panel-kicker">Session state</div>
            <div class="master-room-sidebar-status-title">${escapeHtml(active?.status || (canManageActive ? "gm_control" : "lobby"))}</div>
            <div class="master-room-sidebar-status-copy">
              ${active
                ? `Активная карта: ${escapeHtml(active.title)}`
                : "Сейчас нет активного стола. Открой существующий или добавь новый через верхнюю панель."}
            </div>
            <div class="cabinet-block master-room-mode-note master-room-mode-state-${canManageActive || globalGmMode ? "control" : "lobby"}">
              ${
                canManageActive
                  ? `<strong>GM-слой активен.</strong> Ты видишь весь стол и решаешь, какие разделы раскрыты игрокам.`
                  : `Открыт player-слой. Видны только раскрытые мастером разделы стола, партии и боя.`
              }
            </div>
            <div class="master-room-sidebar-players">
              <div class="master-room-sidebar-players-head">
                <span>Подключённые игроки</span>
                <strong>${escapeHtml(String(activeMembers.length))}</strong>
              </div>
              <div class="master-room-sidebar-player-list">
                ${renderMasterRoomSidebarPlayers(active)}
              </div>
            </div>
          </div>
          `}
        </aside>

        <div class="master-room-stage">
          ${renderMasterRoomUtilityBar(active, canManageActive, battleFocus, globalGmMode)}

          ${MASTER_ROOM_STATE.heroCollapsed || battleFocus ? "" : `
          <div class="cabinet-block master-room-hero" data-cabinet-anchor="status">
            <div class="master-room-hero-backdrop">
              <div class="master-room-hero-topline">MASTER ROOM / ВИРТУАЛЬНЫЙ СТОЛ</div>
              <div class="master-room-hero-layout">
                <div class="master-room-hero-identity">
                  <div class="master-room-hero-portrait">
                    ${
                      activeGmPortrait
                        ? `<img src="${escapeHtml(activeGmPortrait)}" alt="${escapeHtml(heroOwnerName)}" class="master-room-hero-portrait-img">`
                        : `<span class="master-room-hero-portrait-fallback">${escapeHtml(heroOwnerInitial)}</span>`
                    }
                  </div>
                  <div class="master-room-hero-copy">
                    <h3 class="master-room-hero-title">${escapeHtml(active?.title || "Master Room")}</h3>
                    <div class="master-room-hero-subtitle">
                      Сеанс: ${escapeHtml(formatDateTime(active?.updated_at || active?.created_at || new Date().toISOString()))}
                      ${active?.token ? ` • ID стола: ${escapeHtml(active.token)}` : ""}
                    </div>
                    <div class="master-room-hero-owner-row">
                      <span class="master-room-hero-owner-chip">${escapeHtml(heroOwnerName)}</span>
                      <span class="master-room-hero-owner-badge">${canManageActive || globalGmMode ? "GM" : "Участник"}</span>
                      <span class="muted master-room-hero-owner-note">${canManageActive ? "Полный слой стола" : "Открытый слой игрока"}</span>
                    </div>
                  </div>
                </div>
                <div class="master-room-hero-status master-room-hero-status-panel">
                  ${active ? renderMasterRoomHeroSummary(active) : ""}
                  <div class="master-room-hero-roster">
                    ${active ? renderMasterRoomHeroRoster(active) : `<div class="master-room-hero-roster-empty">Нет активного стола.</div>`}
                  </div>
                  ${renderMasterRoomHeroQuickActions(canManageActive)}
                </div>
              </div>
            </div>
          </div>
          `}

          ${createOpen ? `
            <div class="cabinet-block master-room-create-panel" data-cabinet-anchor="create">
              <div class="master-room-create-head">
                <div>
                  <div class="master-room-panel-kicker">Table setup</div>
                  <h4 class="master-room-section-title">Новый стол</h4>
                </div>
                <button class="btn" type="button" id="masterRoomToggleCreateBtn">Отмена</button>
              </div>
              <div class="profile-grid master-room-form-grid">
                <div class="filter-group">
                  <label>Название стола</label>
                  <input id="masterRoomCreateTitle" type="text" value="${escapeHtml(createDraft.title)}" placeholder="Например: Подземелье Арканума">
                </div>
                <div class="filter-group">
                  <label>Token / код</label>
                  <input id="masterRoomCreateToken" type="text" value="${escapeHtml(createDraft.token)}" placeholder="arcanum-party">
                </div>
              </div>
              <div class="cart-buttons master-room-action-row">
                <button class="btn btn-primary" type="button" id="masterRoomCreateBtn">Создать</button>
              </div>
            </div>
          ` : ""}

          ${active ? `
          ${
            battleFocus
              ? `
                ${renderMasterRoomCombatStage(active, canManageActive, globalGmMode)}
                <details class="cabinet-block master-room-battle-context-drawer">
                  <summary class="master-room-combat-drawer-summary">
                    <div>
                      <div class="muted master-room-section-kicker">Table context</div>
                      <h5 class="master-room-section-title">Сцена, видимость и журнал стола</h5>
                      <div class="muted master-room-command-copy">Дополнительный слой боя. Открывается только когда нужен контекст виртуального стола.</div>
                    </div>
                    <span class="meta-item">Открыть</span>
                  </summary>
                  <div class="master-room-battle-context" data-master-room-context="table">
                    ${renderMasterRoomLiveOverview(active, canManageActive, { compact: true })}
                  </div>
                </details>
              `
              : `
                ${renderMasterRoomStageTabs(canManageActive)}
                ${renderMasterRoomNonBattleStage(active, canManageActive)}
              `
          }
          ` : renderMasterRoomEmptyTabletop(canManageActive || globalGmMode)}
          ${renderMasterRoomFloatingNav(battleFocus)}
        </div>
      </div>
    </div>
  `;

  bindMasterRoomActions();
}

async function createMasterRoomTable(title, token) {
  const payload = await apiClientPost("/gm/tables", {
    title: String(title || "").trim(),
    token: String(token || "").trim(),
  });

  applyMasterRoomTableResponse(payload);
  MASTER_ROOM_STATE.createOpen = false;
  clearMasterRoomCreateDraft();
  const lssName = getCurrentLssCharacterName();
  const active = getMasterRoomActiveTable();
  const currentMembership = safeArray(active?.members).find((member) => String(member.user_id || "") === getCurrentUserId());
  if (lssName && currentMembership && String(currentMembership.selected_character_name || "").trim() !== lssName) {
    await syncCurrentMemberFromLss(currentMembership.id, { includeCombat: false });
  }
  renderMasterRoom();

  emitCabinetHistory({
    scope: "gm",
    type: "master_room_create",
    action: "master_room_create",
    title: `Создан стол: ${payload?.table?.title || title}`,
    message: `Token: ${payload?.table?.token || token}`,
  });
}

async function deleteMasterRoomTable(tableId) {
  await apiDelete(`/gm/tables/${encodeURIComponent(String(tableId || ""))}`);
  MASTER_ROOM_STATE.tables = MASTER_ROOM_STATE.tables.filter((entry) => entry.id !== String(tableId || ""));
  MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_STATE.tables[0]?.id || "";
  renderMasterRoom();
}

async function addMemberToMasterRoom(payload) {
  const active = getMasterRoomActiveTable();
  if (!active) {
    showToast("Сначала выбери стол");
    return;
  }

  const body = {};
  if (payload?.user_id) body.user_id = Number(payload.user_id);
  if (payload?.nickname) body.nickname = String(payload.nickname).trim();
  if (payload?.email) body.email = String(payload.email).trim();

  const result = await apiClientPost(`/gm/tables/${active.id}/members`, body);
  applyAndRenderMasterRoom(result);
}

async function removeMemberFromMasterRoom(memberId) {
  const active = getMasterRoomActiveTable();
  if (!active) return;

  await apiDelete(`/gm/tables/${encodeURIComponent(active.id)}/members/${encodeURIComponent(String(memberId || ""))}`);
  await loadMasterRoom();
}

async function patchMasterRoomMember(memberId, patch) {
  const active = getMasterRoomActiveTable();
  if (!active) return;

  const result = await apiClientPatch(
    `/gm/tables/${active.id}/members/${encodeURIComponent(String(memberId || ""))}`,
    patch
  );
  applyAndRenderMasterRoom(result);
}

async function syncCurrentMemberFromLss(memberId, { includeCombat = true } = {}) {
  const snapshot = getCurrentLssCharacterSnapshot();
  if (!snapshot.name) {
    showToast("LSS-персонаж сейчас не загружен");
    return;
  }

  await patchMasterRoomMember(memberId, {
    selected_character_name: snapshot.name,
  });

  if (includeCombat) {
    const active = getMasterRoomActiveTable();
    const combatEntry = getMasterRoomCombatEntry(active, memberId);
    if (combatEntry) {
      await patchMasterRoomCombatant(memberId, {
        name: snapshot.name,
        hp_current: snapshot.hp_current,
        hp_max: snapshot.hp_max,
        ac: snapshot.ac,
        initiative: snapshot.initiative,
        status: combatEntry.status || "ready",
      });
    }
  }
}

async function patchMasterRoomTable(patch) {
  const active = getMasterRoomActiveTable();
  if (!active) return;

  const result = await apiClientPatch(`/gm/tables/${active.id}`, patch);
  applyAndRenderMasterRoom(result);
}

async function bootstrapMasterRoomCombat() {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPost(`/gm/tables/${active.id}/combat/bootstrap`, {});
  applyAndRenderMasterRoom(result);
}

async function patchMasterRoomCombatState(patch) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPatch(`/gm/tables/${active.id}/combat`, patch);
  applyAndRenderMasterRoom(result);
}

async function patchMasterRoomCombatant(memberId, patch) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPatch(
    `/gm/tables/${active.id}/combat/members/${encodeURIComponent(String(memberId || ""))}`,
    patch
  );
  applyAndRenderMasterRoom(result);
}

async function patchMasterRoomCombatEntry(entryId, patch) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPatch(
    `/gm/tables/${active.id}/combat/entries/${encodeURIComponent(String(entryId || ""))}`,
    patch
  );
  applyAndRenderMasterRoom(result);
}

async function rollMasterRoomCombat(payload) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPost(`/gm/tables/${active.id}/combat/roll`, payload);
  MASTER_ROOM_STATE.combatLastRoll = result?.roll || null;
  applyAndRenderMasterRoom(result);
}

async function addEnemyToMasterRoomCombat(payload) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  const result = await apiClientPost(`/gm/tables/${active.id}/combat/enemies`, payload);
  applyAndRenderMasterRoom(result);
}

async function removeMasterRoomCombatEntry(entryId) {
  const active = getMasterRoomActiveTable();
  if (!active) return;
  await apiDelete(`/gm/tables/${encodeURIComponent(active.id)}/combat/entries/${encodeURIComponent(String(entryId || ""))}`);
  await loadMasterRoom();
}

async function addTraderAccessToMasterRoom(traderId) {
  const active = getMasterRoomActiveTable();
  if (!active) return;

  const result = await apiClientPost(`/gm/tables/${active.id}/trader-accesses`, {
    trader_id: Number(traderId),
  });
  applyAndRenderMasterRoom(result);
}

async function removeTraderAccessFromMasterRoom(traderId) {
  const active = getMasterRoomActiveTable();
  if (!active) return;

  await apiDelete(`/gm/tables/${encodeURIComponent(active.id)}/trader-accesses/${encodeURIComponent(String(traderId || ""))}`);
  await loadMasterRoom();
}

async function grantItemToMasterRoomMember(itemId) {
  const active = getMasterRoomActiveTable();
  const membershipId = String(getEl("masterRoomGrantMemberId")?.value || "").trim();
  const quantity = Math.max(1, safeNumber(getEl("masterRoomGrantQuantity")?.value, 1));

  if (!active) return;
  if (!membershipId) {
    showToast("Сначала выбери игрока");
    return;
  }

  const result = await apiClientPost(`/gm/tables/${active.id}/grants/item`, {
    membership_id: Number(membershipId),
    item_id: Number(itemId),
    quantity,
  });
  applyAndRenderMasterRoom(result);
}

function getMasterRoomCombatEntryPatchTarget(entryId) {
  const active = getMasterRoomActiveTable();
  const entry = getMasterRoomCombatEntryById(active, entryId);
  if (!entry) return null;

  return {
    active,
    entry,
    isEnemy: entry.entry_type === "enemy",
    membershipId: entry.membership_id || "",
  };
}

async function patchMasterRoomCombatEntryFromModule(entryId, patch) {
  const target = getMasterRoomCombatEntryPatchTarget(entryId);
  if (!target) {
    showToast("Позиция боя не найдена");
    return;
  }

  if (target.isEnemy) {
    await patchMasterRoomCombatEntry(entryId, patch);
    return;
  }

  if (!target.membershipId) {
    showToast("Участник боя не связан с игроком");
    return;
  }

  await patchMasterRoomCombatant(target.membershipId, patch);
}

function bindMasterRoomCombatModuleBridge() {
  const root = document.querySelector("[data-combat-module]");
  if (!root) return;

  bindCombatModule(root, {
    onNextTurn: async () => {
      const active = getMasterRoomActiveTable();
      const combat = normalizeMasterRoomCombat(active?.combat);
      if (!combat.entries.length) {
        showToast("Сначала собери боевой состав");
        return;
      }
      const nextTurnIndex = (combat.turn_index + 1) % combat.entries.length;
      const nextRound = nextTurnIndex === 0 ? combat.round + 1 : combat.round;
      await patchMasterRoomCombatState({
        round: nextRound,
        turn_index: nextTurnIndex,
        active: true,
      });
      showToast("Ход передан дальше");
    },
    onFocusTurn: async ({ turnIndex }) => {
      const active = getMasterRoomActiveTable();
      const combat = normalizeMasterRoomCombat(active?.combat);
      await patchMasterRoomCombatState({
        round: combat.round,
        turn_index: Math.max(0, safeNumber(turnIndex, 0)),
        active: combat.active,
      });
      showToast("Текущий ход обновлён");
    },
    onLogFilter: ({ filter }) => {
      MASTER_ROOM_STATE.combatLogFilter = String(filter || "all").trim() || "all";
      renderMasterRoom();
    },
    onToggleSecondary: () => {
      MASTER_ROOM_STATE.combatHideSecondary = !MASTER_ROOM_STATE.combatHideSecondary;
      renderMasterRoom();
    },
    onRoll: async (payload) => {
      const dice = String(payload?.dice || MASTER_ROOM_STATE.combatDiceType || "d20").trim() || "d20";
      MASTER_ROOM_STATE.combatDiceType = dice;
      await rollMasterRoomCombat({
        entry_id: payload?.entry_id || null,
        target_entry_id: payload?.target_entry_id || null,
        dice,
        modifier: safeNumber(payload?.modifier, 0),
        damage: Math.max(0, safeNumber(payload?.damage, 0)),
        event_type: String(payload?.event_type || "roll").trim() || "roll",
        reason: String(payload?.reason || "").trim(),
      });
      showToast("Бросок добавлен в лог боя");
    },
    onDamage: async ({ entryId, delta }) => {
      const target = getMasterRoomCombatEntryPatchTarget(entryId);
      if (!target) {
        showToast("Позиция боя не найдена");
        return;
      }
      const nextHp = Math.max(0, safeNumber(target.entry.hp_current, 0) - Math.max(1, safeNumber(delta, 1)));
      await patchMasterRoomCombatEntryFromModule(entryId, { hp_current: nextHp });
      showToast(`Урон применён: -${Math.max(1, safeNumber(delta, 1))}`);
    },
    onHeal: async ({ entryId, delta }) => {
      const target = getMasterRoomCombatEntryPatchTarget(entryId);
      if (!target) {
        showToast("Позиция боя не найдена");
        return;
      }
      const amount = Math.max(1, safeNumber(delta, 1));
      const hpMax = Math.max(0, safeNumber(target.entry.hp_max, 0));
      const nextHp = hpMax > 0
        ? Math.min(hpMax, safeNumber(target.entry.hp_current, 0) + amount)
        : safeNumber(target.entry.hp_current, 0) + amount;
      await patchMasterRoomCombatEntryFromModule(entryId, { hp_current: nextHp });
      showToast(`Лечение применено: +${amount}`);
    },
    onSaveCombatant: async ({ entryId, patch }) => {
      await patchMasterRoomCombatEntryFromModule(entryId, {
        name: String(patch?.name || "").trim(),
        hp_current: Math.max(0, safeNumber(patch?.hp_current, 0)),
        hp_max: Math.max(0, safeNumber(patch?.hp_max, 0)),
        ac: Math.max(0, safeNumber(patch?.ac, 0)),
        initiative: safeNumber(patch?.initiative, 0),
        status: String(patch?.status || "").trim(),
      });
      showToast("Позиция боя обновлена");
    },
    onRemoveEntry: async ({ entryId }) => {
      await removeMasterRoomCombatEntry(entryId);
      showToast("Позиция убрана из боя");
    },
  });
}

function bindMasterRoomActions() {
  bindMasterRoomCombatModuleBridge();
  bindMasterRoomDraftInputs();

  const toggleCreateBtn = getEl("masterRoomToggleCreateBtn");
  if (toggleCreateBtn && toggleCreateBtn.dataset.boundMasterRoomToggleCreate !== "1") {
    toggleCreateBtn.dataset.boundMasterRoomToggleCreate = "1";
    toggleCreateBtn.addEventListener("click", () => {
      MASTER_ROOM_STATE.createOpen = !MASTER_ROOM_STATE.createOpen;
      renderMasterRoom();
    });
  }

  document.querySelectorAll("[data-master-room-open-create]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomOpenCreate === "1") return;
    btn.dataset.boundMasterRoomOpenCreate = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.createOpen = true;
      renderMasterRoom();
      window.setTimeout(() => {
        const titleInput = getEl("masterRoomCreateTitle");
        if (titleInput) titleInput.focus();
      }, 0);
    });
  });

  const reloadBtn = getEl("masterRoomReloadBtn");
  if (reloadBtn && reloadBtn.dataset.boundMasterRoomReload !== "1") {
    reloadBtn.dataset.boundMasterRoomReload = "1";
    reloadBtn.addEventListener("click", async () => {
      try {
        await loadMasterRoom();
        showToast("Master Room обновлён");
      } catch (error) {
        showToast(error?.message || "Не удалось обновить Master Room");
      }
    });
  }

  document.querySelectorAll("[data-master-room-toggle-ui]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomToggleUi === "1") return;
    btn.dataset.boundMasterRoomToggleUi = "1";
    btn.addEventListener("click", () => {
      const key = String(btn.dataset.masterRoomToggleUi || "").trim();
      if (key === "rail") MASTER_ROOM_STATE.railCollapsed = !MASTER_ROOM_STATE.railCollapsed;
      if (key === "hero") MASTER_ROOM_STATE.heroCollapsed = !MASTER_ROOM_STATE.heroCollapsed;
      if (key === "scene") MASTER_ROOM_STATE.sceneCollapsed = !MASTER_ROOM_STATE.sceneCollapsed;
      if (key === "journal") MASTER_ROOM_STATE.journalCollapsed = !MASTER_ROOM_STATE.journalCollapsed;
      persistCabinetUiState();
      renderMasterRoom();
    });
  });

  document.querySelectorAll("[data-master-room-scroll-anchor]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomScrollAnchor === "1") return;
    btn.dataset.boundMasterRoomScrollAnchor = "1";
    btn.addEventListener("click", () => {
      const anchor = String(btn.dataset.masterRoomScrollAnchor || "").trim();
      const hasTarget = !anchor || anchor === "top" || Boolean(document.querySelector(`[data-cabinet-anchor="${anchor}"]`));
      if (!hasTarget && ["scene", "journal", "battle"].includes(anchor)) {
        if (anchor === "scene") MASTER_ROOM_STATE.stageMode = "table";
        if (anchor === "journal") MASTER_ROOM_STATE.stageMode = "journal";
        if (anchor === "battle") MASTER_ROOM_STATE.stageMode = "combat";
        renderMasterRoom();
        window.setTimeout(() => scrollCabinetAnchor(anchor), 0);
        return;
      }
      scrollCabinetAnchor(anchor);
    });
  });

  document.querySelectorAll("[data-master-room-stage-mode]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomStageMode === "1") return;
    btn.dataset.boundMasterRoomStageMode = "1";
    btn.addEventListener("click", () => {
      const active = getMasterRoomActiveTable();
      const canManage = canManageMasterRoomTable(active);
      MASTER_ROOM_STATE.stageMode = normalizeMasterRoomStageMode(btn.dataset.masterRoomStageMode, canManage);
      renderMasterRoom();
    });
  });

  const createBtn = getEl("masterRoomCreateBtn");
  if (createBtn && createBtn.dataset.boundMasterRoomCreate !== "1") {
    createBtn.dataset.boundMasterRoomCreate = "1";
    createBtn.addEventListener("click", async () => {
      const draft = getMasterRoomCreateDraft();
      const title = String(getEl("masterRoomCreateTitle")?.value || draft.title || "").trim();
      const token = String(getEl("masterRoomCreateToken")?.value || draft.token || "").trim();
      if (!title) {
        showToast("Укажи название стола");
        return;
      }
      try {
        await createMasterRoomTable(title, token || title);
      } catch (error) {
        showToast(error?.message || "Не удалось создать стол");
      }
    });
  }

  const inviteInput = getEl("masterRoomInviteQuery");
  if (inviteInput && inviteInput.dataset.boundMasterRoomInviteQuery !== "1") {
    inviteInput.dataset.boundMasterRoomInviteQuery = "1";
    inviteInput.addEventListener("input", () => {
      const cursor = inviteInput.selectionStart ?? String(inviteInput.value || "").length;
      MASTER_ROOM_STATE.inviteQuery = inviteInput.value || "";
      clearTimeout(MASTER_ROOM_STATE.inviteSearchTimer);
      MASTER_ROOM_STATE.inviteSearchTimer = window.setTimeout(async () => {
        try {
          await loadMasterRoomUsers(MASTER_ROOM_STATE.inviteQuery);
          const active = getMasterRoomActiveTable();
          patchMasterRoomResults("masterRoomUserSearchResults", renderMasterRoomUserSearchResults(active));
          restoreMasterRoomInputCursor("masterRoomInviteQuery", cursor);
        } catch (error) {
          console.warn("Master Room user search failed:", error);
        }
      }, 250);
    });
  }

  const saveTableBtn = getEl("masterRoomSaveTableBtn");
  if (saveTableBtn && saveTableBtn.dataset.boundMasterRoomSaveTable !== "1") {
    saveTableBtn.dataset.boundMasterRoomSaveTable = "1";
    saveTableBtn.addEventListener("click", async () => {
      try {
        const active = getMasterRoomActiveTable();
        const draft = getMasterRoomTableDraft(active);
        await patchMasterRoomTable({
          title: String(getEl("masterRoomTableTitle")?.value || draft.title || "").trim(),
          status: String(getEl("masterRoomTableStatus")?.value || draft.status || "").trim(),
          notes: String(getEl("masterRoomTableNotes")?.value ?? draft.notes ?? "").trim(),
          trader_access_mode: String(getEl("masterRoomTraderAccessMode")?.value || "open").trim(),
        });
        clearMasterRoomTableDraft(active?.id);
        showToast("Стол обновлён");
      } catch (error) {
        showToast(error?.message || "Не удалось обновить стол");
      }
    });
  }

  const traderAccessMode = getEl("masterRoomTraderAccessMode");
  if (traderAccessMode && traderAccessMode.dataset.boundMasterRoomTraderMode !== "1") {
    traderAccessMode.dataset.boundMasterRoomTraderMode = "1";
    traderAccessMode.addEventListener("change", async () => {
      await patchMasterRoomTable({
        trader_access_mode: String(traderAccessMode.value || "open").trim(),
      });
      showToast("Режим доступа к торговцам обновлён");
    });
  }

  const addTraderBtn = getEl("masterRoomAddTraderBtn");
  if (addTraderBtn && addTraderBtn.dataset.boundMasterRoomAddTraderBtn !== "1") {
    addTraderBtn.dataset.boundMasterRoomAddTraderBtn = "1";
    addTraderBtn.addEventListener("click", async () => {
      const traderId = safeNumber(getEl("masterRoomTraderSelect")?.value, 0);
      if (!traderId) {
        showToast("Сначала выбери торговца");
        return;
      }
      await addTraderAccessToMasterRoom(traderId);
      showToast("Доступ к торговцу открыт");
    });
  }

  const itemSearchInput = getEl("masterRoomItemSearchInput");
  if (itemSearchInput && itemSearchInput.dataset.boundMasterRoomItemSearch !== "1") {
    itemSearchInput.dataset.boundMasterRoomItemSearch = "1";
    itemSearchInput.addEventListener("input", () => {
      const cursor = itemSearchInput.selectionStart ?? String(itemSearchInput.value || "").length;
      MASTER_ROOM_STATE.itemSearchQuery = itemSearchInput.value || "";
      clearTimeout(MASTER_ROOM_STATE.itemSearchTimer);
      MASTER_ROOM_STATE.itemSearchTimer = window.setTimeout(async () => {
        try {
          await loadMasterRoomItems(MASTER_ROOM_STATE.itemSearchQuery);
          const active = getMasterRoomActiveTable();
          if (active) {
            patchMasterRoomResults("masterRoomItemSearchResults", renderMasterRoomItemSearchResults());
          }
          restoreMasterRoomInputCursor("masterRoomItemSearchInput", cursor);
        } catch (error) {
          console.warn("Master Room item search failed:", error);
        }
      }, 250);
    });
  }

  document.querySelectorAll("[data-master-room-open]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomOpen === "1") return;
    btn.dataset.boundMasterRoomOpen = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.activeTableId = btn.dataset.masterRoomOpen || "";
      renderMasterRoom();
    });
  });

  document.querySelectorAll("[data-master-room-delete]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomDelete === "1") return;
    btn.dataset.boundMasterRoomDelete = "1";
    btn.addEventListener("click", async () => {
      const tableId = btn.dataset.masterRoomDelete || "";
      const table = MASTER_ROOM_STATE.tables.find((entry) => entry.id === tableId);
      const ok = confirm(`Удалить стол "${table?.title || "Стол"}"?`);
      if (!ok) return;
      await deleteMasterRoomTable(tableId);
    });
  });

  document.querySelectorAll("[data-master-room-add-user-id]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomAddUserId === "1") return;
    btn.dataset.boundMasterRoomAddUserId = "1";
    btn.addEventListener("click", async () => {
      await addMemberToMasterRoom({ user_id: btn.dataset.masterRoomAddUserId || "" });
      showToast("Игрок добавлен в стол");
    });
  });

  document.querySelectorAll("[data-master-room-remove-member]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomRemoveMember === "1") return;
    btn.dataset.boundMasterRoomRemoveMember = "1";
    btn.addEventListener("click", async () => {
      const memberId = btn.dataset.masterRoomRemoveMember || "";
      const active = getMasterRoomActiveTable();
      const member = getMasterRoomMemberById(active, memberId);
      const ok = confirm(`Убрать игрока "${member?.nickname || "игрок"}" из стола?`);
      if (!ok) return;
      await removeMemberFromMasterRoom(memberId);
    });
  });

  document.querySelectorAll("[data-master-room-member-visibility]").forEach((select) => {
    if (select.dataset.boundMasterRoomVisibility === "1") return;
    select.dataset.boundMasterRoomVisibility = "1";
    select.addEventListener("change", async () => {
      await patchMasterRoomMember(
        select.dataset.masterRoomMemberVisibility || "",
        { visibility_preset: normalizeMasterRoomVisibility(select.value) }
      );
      showToast("Видимость участника обновлена");
    });
  });

  document.querySelectorAll("[data-master-room-visibility-scope]").forEach((select) => {
    if (select.dataset.boundMasterRoomVisibilityScope === "1") return;
    select.dataset.boundMasterRoomVisibilityScope = "1";
    select.addEventListener("change", async () => {
      const active = getMasterRoomActiveTable();
      const member = getMasterRoomMemberById(active, select.dataset.masterRoomVisibilityScope || "");
      if (!member) return;
      const key = String(select.dataset.masterRoomVisibilityKey || "").trim();
      const matrix = {
        ...getMasterRoomMemberVisibilityMatrix(member),
        [key]: normalizeMasterRoomScope(select.value),
      };
      await patchMasterRoomMember(member.id, {
        hidden_sections: {
          ...(member.hidden_sections || {}),
          visibility_matrix: matrix,
        },
      });
      showToast("Visibility matrix обновлена");
    });
  });

  document.querySelectorAll("[data-master-room-field-visibility-member]").forEach((select) => {
    if (select.dataset.boundMasterRoomFieldVisibility === "1") return;
    select.dataset.boundMasterRoomFieldVisibility = "1";
    select.addEventListener("change", async () => {
      const active = getMasterRoomActiveTable();
      const member = getMasterRoomMemberById(active, select.dataset.masterRoomFieldVisibilityMember || "");
      if (!member || !canEditMasterRoomMemberVisibility(member, active)) return;

      const groupKey = String(select.dataset.masterRoomFieldVisibilityGroup || "").trim();
      const fieldKey = String(select.dataset.masterRoomFieldVisibilityKey || "").trim();
      if (!groupKey || !fieldKey) return;

      const fields = getMasterRoomMemberVisibilityFields(member);
      fields[groupKey] = { ...(fields[groupKey] || {}) };
      const nextValue = String(select.value || "").trim();
      if (nextValue) {
        fields[groupKey][fieldKey] = normalizeMasterRoomScope(nextValue);
      } else {
        delete fields[groupKey][fieldKey];
      }

      await patchMasterRoomMember(member.id, {
        hidden_sections: {
          ...(member.hidden_sections || {}),
          visibility_fields: fields,
        },
      });
      showToast("Видимость поля LSS обновлена");
    });
  });

  document.querySelectorAll("[data-master-room-member-role]").forEach((select) => {
    if (select.dataset.boundMasterRoomMemberRole === "1") return;
    select.dataset.boundMasterRoomMemberRole = "1";
    select.addEventListener("change", async () => {
      await patchMasterRoomMember(
        select.dataset.masterRoomMemberRole || "",
        { role_in_table: normalizeMasterRoomRole(select.value) }
      );
      showToast("Роль участника обновлена");
    });
  });

  document.querySelectorAll("[data-master-room-member-character]").forEach((input) => {
    if (input.dataset.boundMasterRoomCharacter === "1") return;
    input.dataset.boundMasterRoomCharacter = "1";
    input.addEventListener("input", () => {
      const memberId = input.dataset.masterRoomMemberCharacter || "";
      if (!memberId) return;
      MASTER_ROOM_STATE.memberCharacterDrafts[memberId] = input.value || "";
    });
    input.addEventListener("change", async () => {
      const memberId = input.dataset.masterRoomMemberCharacter || "";
      await patchMasterRoomMember(memberId, { selected_character_name: String(input.value || "").trim() });
      delete MASTER_ROOM_STATE.memberCharacterDrafts[memberId];
      showToast("Персонаж участника обновлён");
    });
  });

  document.querySelectorAll("[data-master-room-open-sheet]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomOpenSheet === "1") return;
    btn.dataset.boundMasterRoomOpenSheet = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.activeSheetMemberId = btn.dataset.masterRoomOpenSheet || "";
      renderMasterRoom();
    });
  });

  document.querySelectorAll("[data-master-room-member-character-select]").forEach((select) => {
    if (select.dataset.boundMasterRoomMemberCharacterSelect === "1") return;
    select.dataset.boundMasterRoomMemberCharacterSelect = "1";
    select.addEventListener("change", async () => {
      const characterId = safeNumber(select.value, 0);
      if (!characterId) return;
      await patchMasterRoomMember(
        select.dataset.masterRoomMemberCharacterSelect || "",
        { selected_character_id: characterId }
      );
      showToast("Персонаж из пула привязан к участнику");
    });
  });

  document.querySelectorAll("[data-master-room-use-lss]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomUseLss === "1") return;
    btn.dataset.boundMasterRoomUseLss = "1";
    btn.addEventListener("click", async () => {
      await syncCurrentMemberFromLss(btn.dataset.masterRoomUseLss || "");
      showToast("Персонаж из LSS добавлен в стол");
    });
  });

  document.querySelectorAll("[data-master-room-open-lss]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomOpenLss === "1") return;
    btn.dataset.boundMasterRoomOpenLss = "1";
    btn.addEventListener("click", async () => {
      await switchCabinetTab("lss");
    });
  });

  document.querySelectorAll("[data-master-room-switch-tab]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomSwitchTab === "1") return;
    btn.dataset.boundMasterRoomSwitchTab = "1";
    btn.addEventListener("click", async () => {
      const tabName = String(btn.dataset.masterRoomSwitchTab || "").trim();
      if (!tabName) return;
      await switchCabinetTab(tabName);
    });
  });

  document.querySelectorAll("[data-master-room-reload-inline]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomReloadInline === "1") return;
    btn.dataset.boundMasterRoomReloadInline = "1";
    btn.addEventListener("click", async () => {
      try {
        await loadMasterRoom();
        showToast("Master Room обновлён");
      } catch (error) {
        showToast(error?.message || "Не удалось обновить Master Room");
      }
    });
  });

  document.querySelectorAll("[data-master-room-scroll-context]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomScrollContext === "1") return;
    btn.dataset.boundMasterRoomScrollContext = "1";
    btn.addEventListener("click", () => {
      const overview = btn.closest(".master-room-live-grid");
      const contextDrawer = document.querySelector(".master-room-battle-context-drawer");
      if (contextDrawer && "open" in contextDrawer) contextDrawer.open = true;
      const target = btn.dataset.masterRoomScrollContext === "journal"
        ? overview?.querySelector(".master-room-event-journal-panel")
          || document.querySelector(".master-room-battle-context .master-room-event-journal-panel")
          || document.querySelector(".master-room-event-journal-panel")
        : document.querySelector(".master-room-battle-context")
          || overview
          || document.querySelector(".master-room-live-grid");
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  const characterPoolSelect = getEl("masterRoomCharacterPoolSelect");
  if (characterPoolSelect && characterPoolSelect.dataset.boundMasterRoomCharacterPool !== "1") {
    characterPoolSelect.dataset.boundMasterRoomCharacterPool = "1";
    characterPoolSelect.addEventListener("change", () => {
      MASTER_ROOM_STATE.selectedCharacterPoolValue = String(characterPoolSelect.value || "lss-current").trim() || "lss-current";
      renderMasterRoom();
    });
  }

  const applyCharacterPoolBtn = getEl("masterRoomApplyCharacterPoolBtn");
  if (applyCharacterPoolBtn && applyCharacterPoolBtn.dataset.boundMasterRoomApplyCharacter !== "1") {
    applyCharacterPoolBtn.dataset.boundMasterRoomApplyCharacter = "1";
    applyCharacterPoolBtn.addEventListener("click", async () => {
      const active = getMasterRoomActiveTable();
      const currentMember = safeArray(active?.members).find((member) => String(member.user_id || "") === getCurrentUserId());
      if (!currentMember) {
        showToast("Сначала зайди в стол как участник");
        return;
      }
      const selectedValue = String(MASTER_ROOM_STATE.selectedCharacterPoolValue || "lss-current").trim() || "lss-current";
      if (selectedValue === "lss-current") {
        await syncCurrentMemberFromLss(currentMember.id);
        showToast("Персонаж из LSS подтверждён для этого стола");
        return;
      }
      const selectedCharacter = getMasterRoomSelectedCharacterPoolEntry();
      if (!selectedCharacter) {
        showToast("Сначала выбери персонажа из пула");
        return;
      }
      await patchMasterRoomMember(currentMember.id, {
        selected_character_id: selectedCharacter.id,
      });
      showToast("Персонаж из пула привязан к столу");
    });
  }

  document.querySelectorAll("[data-master-room-remove-trader-id]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomRemoveTraderId === "1") return;
    btn.dataset.boundMasterRoomRemoveTraderId = "1";
    btn.addEventListener("click", async () => {
      await removeTraderAccessFromMasterRoom(btn.dataset.masterRoomRemoveTraderId || "");
      showToast("Доступ к торговцу закрыт");
    });
  });

  document.querySelectorAll("[data-master-room-grant-item-id]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomGrantItemId === "1") return;
    btn.dataset.boundMasterRoomGrantItemId = "1";
    btn.addEventListener("click", async () => {
      await grantItemToMasterRoomMember(btn.dataset.masterRoomGrantItemId || "");
      showToast("Предмет выдан игроку");
    });
  });

  const enemySearchInput = getEl("masterRoomEnemySearchInput");
  if (enemySearchInput && enemySearchInput.dataset.boundMasterRoomEnemySearch !== "1") {
    enemySearchInput.dataset.boundMasterRoomEnemySearch = "1";
    enemySearchInput.addEventListener("input", () => {
      const cursor = enemySearchInput.selectionStart ?? String(enemySearchInput.value || "").length;
      MASTER_ROOM_STATE.enemyQuery = enemySearchInput.value || "";
      const active = getMasterRoomActiveTable();
      if (active) {
        renderMasterRoom();
        restoreMasterRoomInputCursor("masterRoomEnemySearchInput", cursor);
      }
    });
  }

  document.querySelectorAll("[data-master-room-add-enemy]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomAddEnemy === "1") return;
    btn.dataset.boundMasterRoomAddEnemy = "1";
    btn.addEventListener("click", async () => {
      const enemyId = btn.dataset.masterRoomAddEnemy || "";
      const source = safeArray(MASTER_ROOM_STATE.enemyCatalog).find((entry) => entry.id === enemyId);
      if (!source) {
        showToast("Противник не найден");
        return;
      }
      await addEnemyToMasterRoomCombat({
        name: source.title,
        hp_current: source.hp,
        hp_max: source.hp,
        ac: source.ac,
        initiative: source.initiative,
        status: "hostile",
        source: source.source || "encyclopedia",
        enemy_ref: source.id,
        attacks: source.attacks || [],
        abilities: source.abilities || {},
        spells: source.spells || [],
      });
      showToast(`Противник добавлен: ${source.title}`);
    });
  });

  const addManualEnemyBtn = getEl("masterRoomAddManualEnemyBtn");
  if (addManualEnemyBtn && addManualEnemyBtn.dataset.boundMasterRoomAddManualEnemy !== "1") {
    addManualEnemyBtn.dataset.boundMasterRoomAddManualEnemy = "1";
    addManualEnemyBtn.addEventListener("click", async () => {
      const name = String(getEl("masterRoomManualEnemyName")?.value || "").trim();
      if (!name) {
        showToast("Укажи имя противника");
        return;
      }
      await addEnemyToMasterRoomCombat({
        name,
        hp_current: Math.max(1, safeNumber(getEl("masterRoomManualEnemyHp")?.value, 10)),
        hp_max: Math.max(1, safeNumber(getEl("masterRoomManualEnemyHp")?.value, 10)),
        ac: Math.max(0, safeNumber(getEl("masterRoomManualEnemyAc")?.value, 10)),
        initiative: safeNumber(getEl("masterRoomManualEnemyInit")?.value, 0),
        status: "hostile",
        source: "manual",
      });
      showToast(`Противник добавлен: ${name}`);
    });
  }

  const combatBootstrapBtn = getEl("masterRoomCombatBootstrapBtn");
  if (combatBootstrapBtn && combatBootstrapBtn.dataset.boundMasterRoomCombatBootstrap !== "1") {
    combatBootstrapBtn.dataset.boundMasterRoomCombatBootstrap = "1";
    combatBootstrapBtn.addEventListener("click", async () => {
      await bootstrapMasterRoomCombat();
      showToast("Боевой состав собран из участников стола");
    });
  }

  const combatSaveStateBtn = getEl("masterRoomCombatSaveStateBtn");
  if (combatSaveStateBtn && combatSaveStateBtn.dataset.boundMasterRoomCombatState !== "1") {
    combatSaveStateBtn.dataset.boundMasterRoomCombatState = "1";
    combatSaveStateBtn.addEventListener("click", async () => {
      await patchMasterRoomCombatState({
        round: Math.max(1, safeNumber(getEl("masterRoomCombatRound")?.value, 1)),
        turn_index: Math.max(0, safeNumber(getEl("masterRoomCombatTurnIndex")?.value, 0)),
        active: String(getEl("masterRoomCombatActiveState")?.value || "inactive") === "active",
      });
      showToast("Фаза боя обновлена");
    });
  }

  [getEl("masterRoomCombatNextTurnBtn"), getEl("masterRoomCombatNextTurnQuickBtn")].filter(Boolean).forEach((combatNextTurnBtn) => {
    if (combatNextTurnBtn.dataset.boundMasterRoomCombatNext === "1") return;
    combatNextTurnBtn.dataset.boundMasterRoomCombatNext = "1";
    combatNextTurnBtn.addEventListener("click", async () => {
      const active = getMasterRoomActiveTable();
      const combat = normalizeMasterRoomCombat(active?.combat);
      if (!combat.entries.length) {
        showToast("Сначала собери боевой состав");
        return;
      }
      const nextTurnIndex = (combat.turn_index + 1) % combat.entries.length;
      const nextRound = nextTurnIndex === 0 ? combat.round + 1 : combat.round;
      await patchMasterRoomCombatState({
        round: nextRound,
        turn_index: nextTurnIndex,
        active: true,
      });
      showToast("Ход передан дальше");
    });
  });

  document.querySelectorAll("[data-master-room-focus-turn]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomFocusTurn === "1") return;
    btn.dataset.boundMasterRoomFocusTurn = "1";
    btn.addEventListener("click", async () => {
      const turnIndex = Math.max(0, safeNumber(btn.dataset.masterRoomFocusTurn, 0));
      const active = getMasterRoomActiveTable();
      const combat = normalizeMasterRoomCombat(active?.combat);
      await patchMasterRoomCombatState({
        round: combat.round,
        turn_index: turnIndex,
        active: combat.active,
      });
      showToast("Текущий ход обновлён");
    });
  });

  const combatRollBtn = getEl("masterRoomCombatRollBtn");
  if (combatRollBtn && combatRollBtn.dataset.boundMasterRoomCombatRoll !== "1") {
    combatRollBtn.dataset.boundMasterRoomCombatRoll = "1";
    combatRollBtn.addEventListener("click", async () => {
      const actorEntryId = String(getEl("masterRoomCombatRollActor")?.value || "").trim();
      const eventType = String(getEl("masterRoomCombatEventType")?.value || "roll").trim();
      MASTER_ROOM_STATE.combatEventType = eventType;
      await rollMasterRoomCombat({
        entry_id: actorEntryId || null,
        target_entry_id: String(getEl("masterRoomCombatTarget")?.value || "").trim() || null,
        dice: String(getEl("masterRoomCombatRollDice")?.value || "d20").trim(),
        modifier: safeNumber(getEl("masterRoomCombatRollModifier")?.value, 0),
        damage: safeNumber(getEl("masterRoomCombatDamage")?.value, 0),
        event_type: eventType,
        reason: String(getEl("masterRoomCombatRollReason")?.value || "").trim(),
      });
      showToast("Бросок добавлен в лог боя");
    });
  }

  const combatEventType = getEl("masterRoomCombatEventType");
  if (combatEventType && combatEventType.dataset.boundMasterRoomCombatEventType !== "1") {
    combatEventType.dataset.boundMasterRoomCombatEventType = "1";
    combatEventType.addEventListener("change", () => {
      MASTER_ROOM_STATE.combatEventType = String(combatEventType.value || "roll").trim();
    });
  }

  document.querySelectorAll("[data-master-room-combat-quick-event]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatQuickEvent === "1") return;
    btn.dataset.boundMasterRoomCombatQuickEvent = "1";
    btn.addEventListener("click", () => {
      const nextType = String(btn.dataset.masterRoomCombatQuickEvent || "roll").trim() || "roll";
      MASTER_ROOM_STATE.combatEventType = nextType;
      const eventTypeSelect = getEl("masterRoomCombatEventType");
      if (eventTypeSelect) eventTypeSelect.value = nextType;
      const reasonInput = getEl("masterRoomCombatRollReason");
      if (reasonInput && !String(reasonInput.value || "").trim()) {
        reasonInput.value = btn.textContent?.trim() || nextType;
      }
      document.querySelector(".master-room-action-console-panel")?.scrollIntoView({ behavior: "smooth", block: "center" });
      getEl("masterRoomCombatRollActor")?.focus?.();
    });
  });

  document.querySelectorAll("[data-master-room-combat-save]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatSave === "1") return;
    btn.dataset.boundMasterRoomCombatSave = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatSave || "";
      const active = getMasterRoomActiveTable();
      const entry = getMasterRoomCombatEntryById(active, entryId);
      const patch = {
        name: String(getEl(`masterRoomCombatName-${entryId}`)?.value || "").trim(),
        hp_current: Math.max(0, safeNumber(getEl(`masterRoomCombatHpCurrent-${entryId}`)?.value, 0)),
        hp_max: Math.max(0, safeNumber(getEl(`masterRoomCombatHpMax-${entryId}`)?.value, 0)),
        ac: Math.max(0, safeNumber(getEl(`masterRoomCombatAc-${entryId}`)?.value, 0)),
        initiative: safeNumber(getEl(`masterRoomCombatInit-${entryId}`)?.value, 0),
        status: String(getEl(`masterRoomCombatStatus-${entryId}`)?.value || "").trim(),
      };
      if (entry?.entry_type === "enemy") {
        await patchMasterRoomCombatEntry(entryId, patch);
      } else {
        await patchMasterRoomCombatant(entry?.membership_id || "", patch);
      }
      showToast("Позиция боя обновлена");
    });
  });

  document.querySelectorAll("[data-master-room-combat-damage]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatDamage === "1") return;
    btn.dataset.boundMasterRoomCombatDamage = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatDamage || "";
      const active = getMasterRoomActiveTable();
      const entry = getMasterRoomCombatEntryById(active, entryId);
      const delta = Math.max(1, safeNumber(getEl(`masterRoomCombatDelta-${entryId}`)?.value, 1));
      const nextHp = Math.max(0, safeNumber(entry?.hp_current, 0) - delta);
      if (entry?.entry_type === "enemy") {
        await patchMasterRoomCombatEntry(entryId, { hp_current: nextHp });
      } else {
        await patchMasterRoomCombatant(entry?.membership_id || "", { hp_current: nextHp });
      }
      showToast(`Урон применён: -${delta}`);
    });
  });

  document.querySelectorAll("[data-master-room-combat-heal]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatHeal === "1") return;
    btn.dataset.boundMasterRoomCombatHeal = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatHeal || "";
      const active = getMasterRoomActiveTable();
      const entry = getMasterRoomCombatEntryById(active, entryId);
      const delta = Math.max(1, safeNumber(getEl(`masterRoomCombatDelta-${entryId}`)?.value, 1));
      const hpMax = Math.max(0, safeNumber(entry?.hp_max, 0));
      const nextHp = hpMax > 0
        ? Math.min(hpMax, safeNumber(entry?.hp_current, 0) + delta)
        : safeNumber(entry?.hp_current, 0) + delta;
      if (entry?.entry_type === "enemy") {
        await patchMasterRoomCombatEntry(entryId, { hp_current: nextHp });
      } else {
        await patchMasterRoomCombatant(entry?.membership_id || "", { hp_current: nextHp });
      }
      showToast(`Лечение применено: +${delta}`);
    });
  });

  document.querySelectorAll("[data-master-room-combat-use-lss]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatUseLss === "1") return;
    btn.dataset.boundMasterRoomCombatUseLss = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatUseLss || "";
      const active = getMasterRoomActiveTable();
      const entry = getMasterRoomCombatEntryById(active, entryId);
      const membershipId = entry?.membership_id || "";
      await syncCurrentMemberFromLss(membershipId, { includeCombat: false });
      const snapshot = getCurrentLssCharacterSnapshot();
      await patchMasterRoomCombatant(membershipId, {
        name: snapshot.name,
        hp_current: snapshot.hp_current,
        hp_max: snapshot.hp_max,
        ac: snapshot.ac,
        initiative: snapshot.initiative,
      });
      showToast("Боевые статы подтянуты из LSS");
    });
  });

  const diceToggleBtn = getEl("masterRoomDiceToggleBtn");
  if (diceToggleBtn && diceToggleBtn.dataset.boundMasterRoomDiceToggle !== "1") {
    diceToggleBtn.dataset.boundMasterRoomDiceToggle = "1";
    diceToggleBtn.addEventListener("click", () => {
      MASTER_ROOM_STATE.combatDiceOpen = !MASTER_ROOM_STATE.combatDiceOpen;
      renderMasterRoom();
    });
  }

  const combatLogToggleBtn = getEl("masterRoomCombatLogToggleBtn");
  if (combatLogToggleBtn && combatLogToggleBtn.dataset.boundMasterRoomCombatLogToggle !== "1") {
    combatLogToggleBtn.dataset.boundMasterRoomCombatLogToggle = "1";
    combatLogToggleBtn.addEventListener("click", () => {
      MASTER_ROOM_STATE.combatLogOpen = !MASTER_ROOM_STATE.combatLogOpen;
      renderMasterRoom();
    });
  }

  document.querySelectorAll("[data-master-room-combat-filter]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatFilter === "1") return;
    btn.dataset.boundMasterRoomCombatFilter = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.combatLogFilter = String(btn.dataset.masterRoomCombatFilter || "all").trim() || "all";
      renderMasterRoom();
    });
  });

  document.querySelectorAll("[data-master-room-combat-secondary-toggle]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatSecondary === "1") return;
    btn.dataset.boundMasterRoomCombatSecondary = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.combatHideSecondary = !MASTER_ROOM_STATE.combatHideSecondary;
      renderMasterRoom();
    });
  });

  document.querySelectorAll("[data-master-room-roll-die]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomRollDie === "1") return;
    btn.dataset.boundMasterRoomRollDie = "1";
    btn.addEventListener("click", async () => {
      const die = String(btn.dataset.masterRoomRollDie || "d20").trim().toLowerCase();
      MASTER_ROOM_STATE.combatDiceType = die;
      const actorEntryId = String(getEl("masterRoomCombatRollActor")?.value || "").trim();
      await rollMasterRoomCombat({
        entry_id: actorEntryId || null,
        dice: die,
        modifier: 0,
        event_type: "roll",
        reason: "Быстрый бросок",
      });
      showToast(`Брошен ${die.toUpperCase()}`);
    });
  });

  document.querySelectorAll("[data-master-room-combat-remove]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatRemove === "1") return;
    btn.dataset.boundMasterRoomCombatRemove = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatRemove || "";
      await removeMasterRoomCombatEntry(entryId);
      showToast("Позиция убрана из боя");
    });
  });

  document.querySelectorAll("[data-master-room-combat-attack]").forEach((btn) => {
    if (btn.dataset.boundMasterRoomCombatAttack === "1") return;
    btn.dataset.boundMasterRoomCombatAttack = "1";
    btn.addEventListener("click", async () => {
      const entryId = btn.dataset.masterRoomCombatAttack || "";
      const attackName = String(btn.dataset.masterRoomCombatAttackName || "Действие").trim();
      const rollDiceInput = getEl("masterRoomCombatRollDice");
      const rollReasonInput = getEl("masterRoomCombatRollReason");
      const rollActorSelect = getEl("masterRoomCombatRollActor");
      if (rollDiceInput) rollDiceInput.value = MASTER_ROOM_STATE.combatDiceType || "d20";
      if (rollReasonInput) rollReasonInput.value = attackName;
      const eventTypeSelect = getEl("masterRoomCombatEventType");
      if (eventTypeSelect) {
        eventTypeSelect.value = "attack";
        MASTER_ROOM_STATE.combatEventType = "attack";
      }
      if (rollActorSelect) rollActorSelect.value = entryId;
      await rollMasterRoomCombat({
        entry_id: entryId,
        dice: MASTER_ROOM_STATE.combatDiceType || "d20",
        modifier: 0,
        event_type: "attack",
        reason: attackName,
      });
      showToast(`В лог добавлено действие: ${attackName}`);
    });
  });
}



// ------------------------------------------------------------
// 🧭 CABINET UX CLEANUP / LOCAL NAVIGATION
// ------------------------------------------------------------
function getActiveCabinetSectionRoot() {
  const targetId = getSectionIdForTab(CABINET_STATE.activeTab);
  return targetId ? getEl(targetId) : null;
}

function getCabinetScrollContainer() {
  const modal = getEl("cabinetModal");
  const activeRoot = getActiveCabinetSectionRoot();
  const candidates = [
    activeRoot?.closest(".cabinet-main"),
    modal?.querySelector(".cabinet-main"),
    modal?.querySelector(".cabinet-modal-content"),
    modal?.querySelector(".modal-content"),
    document.scrollingElement,
    document.documentElement,
  ].filter(Boolean);

  return (
    candidates.find((entry) => {
      try {
        return entry.scrollHeight > entry.clientHeight + 8;
      } catch (_) {
        return false;
      }
    }) ||
    candidates[0] ||
    null
  );
}

function getLastVisibleCabinetPanel(root) {
  if (!root) return null;
  const candidates = collectCabinetAnchorPanels(root).filter((entry) => {
    try {
      const style = window.getComputedStyle(entry);
      return style.display !== "none" && style.visibility !== "hidden" && entry.offsetHeight > 0;
    } catch (_) {
      return true;
    }
  });
  return candidates[candidates.length - 1] || root.lastElementChild || root;
}

function scrollCabinetEdge(mode = "top") {
  const normalized = String(mode || "top").trim().toLowerCase();
  const activeRoot = getActiveCabinetSectionRoot();
  const scroller = getCabinetScrollContainer();
  const target = normalized === "bottom" ? getLastVisibleCabinetPanel(activeRoot) : activeRoot;

  if (target && typeof target.scrollIntoView === "function") {
    try {
      target.scrollIntoView({
        behavior: "smooth",
        block: normalized === "bottom" ? "end" : "start",
        inline: "nearest",
      });
    } catch (_) {}
  }

  if (scroller && "scrollTo" in scroller) {
    try {
      const top = normalized === "bottom" ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0;
      scroller.scrollTo({ top, behavior: "smooth" });
      return;
    } catch (_) {}
  }

  window.scrollTo({
    top: normalized === "bottom" ? document.documentElement.scrollHeight : 0,
    behavior: "smooth",
  });
}

function getPanelLabel(panel, index = 0) {
  const title =
    panel.querySelector?.("h1,h2,h3,h4,.account-hub-module-title,.quest-ref-title,.history-ref-entry-title,.notes-ref-title,.files-ref-title,.inventory-ref-title")?.textContent ||
    panel.getAttribute?.("aria-label") ||
    panel.dataset?.label ||
    `Блок ${index + 1}`;

  return String(title || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 42) || `Блок ${index + 1}`;
}

function collectCabinetAnchorPanels(root) {
  if (!root) return [];

  const candidates = Array.from(
    root.querySelectorAll(
      ":scope > .cabinet-block, :scope > .collection-wrapper, :scope > .inventory-ref-shell, :scope > .quest-ref-shell, :scope > .notes-ref-shell, :scope > .history-ref-shell, :scope > .files-ref-shell, :scope > .map-reference-layout, :scope > .account-hub-shell, :scope > .codex-ref-shell, :scope > .bestiari-ref-shell, :scope > .cabinet-ux-disclosure"
    )
  );

  const filtered = candidates.filter((child) => {
    if (!child || child.nodeType !== 1) return false;
    if (child.classList.contains("cabinet-ux-toolbar")) return false;
    return !child.classList.contains("tab-hidden");
  });

  if (filtered.length) return filtered;

  return Array.from(root.children || []).filter((child) => {
    if (!child || child.nodeType !== 1) return false;
    if (child.classList.contains("cabinet-ux-toolbar")) return false;
    return !child.classList.contains("tab-hidden");
  });
}


function getCabinetDisclosureTitleFor(panel, index = 0) {
  const explicit = panel?.dataset?.cabinetDisclosureTitle;
  if (explicit) return explicit;

  const classMap = [
    ["inventory-ref-toolbar", "Фильтры и категории"],
    ["inventory-ref-rail", "Слоты, эффекты и экипировка"],
    ["custom-item-form", "Добавление предмета"],
    ["files-ref-upload", "Загрузка файлов"],
    ["files-ref-toolbar", "Фильтры файлов"],
    ["files-ref-detail", "Детали и редактирование файла"],
    ["notes-ref-gm-panel", "Сообщение от ГМа"],
    ["notes-ref-toolbar", "Действия заметок"],
    ["notes-ref-preview-panel", "Предпросмотр"],
    ["quest-ref-controls", "Фильтры и создание"],
    ["quest-ref-filter-panel", "Фильтры заданий"],
    ["quest-ref-form", "Создание / редактирование задания"],
    ["quest-ref-detail", "Детали выбранного задания"],
    ["history-ref-toolbar", "Фильтры истории"],
    ["history-ref-detail", "Детали события"],
    ["map-reference-controls", "Фильтры и режимы карты"],
    ["map-reference-sidebar", "Метки, события и детали"],
    ["map-active-markers-dock", "Активные метки"],
    ["account-hub-edit-panel", "Редактирование профиля"],
    ["account-media-slot", "Медиа профиля"],
    ["account-showcase-upload", "Загрузка витрины"],
    ["account-social-search", "Поиск игроков"],
    ["account-trade-console", "Передача предметов"],
    ["account-messenger-info", "Информация о диалоге"],
    ["master-room-create-panel", "Создание стола"],
    ["master-room-tools-panel", "Инструменты ГМа"],
    ["master-room-visibility-board", "Видимость и доступы"],
  ];

  for (const [className, title] of classMap) {
    if (panel?.classList?.contains(className)) return title;
  }

  return getPanelLabel(panel, index);
}

function isInsideCabinetDisclosure(element) {
  return Boolean(element?.closest?.("details.cabinet-ux-disclosure, details.cabinet-ux-subdisclosure"));
}

function unwrapCabinetSubDisclosures(root) {
  if (!root) return;

  Array.from(root.querySelectorAll("details.cabinet-ux-subdisclosure")).forEach((details) => {
    const content = details.querySelector(":scope > .cabinet-ux-disclosure-content");
    const children = content ? Array.from(content.children) : [];
    if (!children.length) {
      details.remove();
      return;
    }
    details.replaceWith(...children);
  });
}

function collectCabinetConfigPanels(root) {
  if (!root || shouldSkipProgressiveDisclosure()) return [];

  const selectors = [
    ".inventory-ref-toolbar",
    ".inventory-ref-rail",
    ".custom-item-form",
    ".files-ref-upload",
    ".files-ref-toolbar",
    ".files-ref-detail",
    ".notes-ref-gm-panel",
    ".notes-ref-toolbar",
    ".notes-ref-preview-panel",
    ".quest-ref-controls",
    ".quest-ref-filter-panel",
    ".quest-ref-form",
    ".quest-ref-detail",
    ".history-ref-toolbar",
    ".history-ref-detail",
    ".map-reference-controls",
    ".map-reference-sidebar",
    ".map-active-markers-dock",
    ".account-hub-edit-panel",
    ".account-media-slot",
    ".account-showcase-upload",
    ".account-social-search",
    ".account-trade-console",
    ".account-messenger-info",
    ".master-room-create-panel",
    ".master-room-tools-panel",
    ".master-room-visibility-board",
  ];

  const seen = new Set();
  return selectors.flatMap((selector) => Array.from(root.querySelectorAll(selector)))
    .filter((panel) => {
      if (!panel || panel.nodeType !== 1) return false;
      if (seen.has(panel)) return false;
      if (panel.classList.contains("cabinet-ux-toolbar")) return false;
      if (panel.closest("#cabinet-lss")) return false;
      if (isInsideCabinetDisclosure(panel)) return false;
      if (panel.dataset.cabinetNoDisclosure === "1") return false;
      seen.add(panel);
      return true;
    });
}

function wrapCabinetConfigPanels(root) {
  if (!root || shouldSkipProgressiveDisclosure()) return;

  const compact = readCabinetCompactMode(CABINET_STATE.activeTab);
  const panels = collectCabinetConfigPanels(root);

  panels.forEach((panel, index) => {
    const details = document.createElement("details");
    details.className = "cabinet-ux-disclosure cabinet-ux-subdisclosure cabinet-ux-config-disclosure";
    details.dataset.cabinetDisclosure = panel.id || `cabinet-config-${CABINET_STATE.activeTab}-${index}`;
    if (!panel.id) panel.id = details.dataset.cabinetDisclosure;
    details.dataset.cabinetAnchor = panel.id;
    details.open = !compact;

    const summaryWrapper = document.createElement("div");
    summaryWrapper.innerHTML = `
      <summary class="cabinet-ux-disclosure-summary cabinet-ux-config-summary">
        <span>${escapeHtml(getCabinetDisclosureTitleFor(panel, index))}</span>
        <strong>${details.open ? "Скрыть" : "Открыть"}</strong>
      </summary>
    `.trim();
    const summary = summaryWrapper.firstElementChild;

    const content = document.createElement("div");
    content.className = "cabinet-ux-disclosure-content";

    panel.before(details);
    content.appendChild(panel);
    details.append(summary, content);
  });
}

function readCabinetCompactMode(tabName = CABINET_STATE.activeTab) {
  try {
    const raw = localStorage.getItem(`dndTrader.cabinet.compact.${tabName}`);
    if (raw === null) return true;
    return raw !== "0";
  } catch (_) {
    return true;
  }
}

function writeCabinetCompactMode(tabName, enabled) {
  try {
    localStorage.setItem(`dndTrader.cabinet.compact.${tabName}`, enabled ? "1" : "0");
  } catch (_) {}
}

function scrollCabinetTo(target) {
  if (!target) return;

  const root = getActiveCabinetSectionRoot();
  if (target === root) {
    scrollCabinetEdge("top");
    return;
  }

  const scroller = getCabinetScrollContainer();
  if (scroller && "scrollTo" in scroller) {
    try {
      const containerRect = scroller.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const nextTop = scroller.scrollTop + targetRect.top - containerRect.top - 18;
      scroller.scrollTo({ top: Math.max(0, nextTop), behavior: "smooth" });
      return;
    } catch (_) {}
  }

  target.scrollIntoView({ behavior: "smooth", block: "start" });
}

function unwrapCabinetDisclosures(root) {
  if (!root) return;

  unwrapCabinetSubDisclosures(root);

  Array.from(root.querySelectorAll(":scope > details.cabinet-ux-disclosure")).forEach((details) => {
    const content = details.querySelector(":scope > .cabinet-ux-disclosure-content");
    const children = content ? Array.from(content.children) : [];
    if (!children.length) {
      details.remove();
      return;
    }
    details.replaceWith(...children);
  });
}

function shouldSkipProgressiveDisclosure() {
  // ROUND 41: generic cabinet drawers are removed globally.
  // Each module must decide what is primary, what is secondary, and what belongs
  // to its own local drawer. The automatic wrapper created duplicate empty
  // "шторки" and made reference-driven screens read like admin pages.
  return true;
}

function shouldSkipCabinetUxToolbar() {
  // ROUND 41: remove the temporary "Навигация раздела" toolbar globally.
  // It consumed the first screen and duplicated the real module navigation.
  return true;
}

function isCabinetPanelEssential(panel, index) {
  if (!panel) return false;
  if (panel.dataset?.cabinetAlwaysOpen === "1") return true;
  if (panel.classList?.contains("cabinet-ux-toolbar")) return true;

  // First visual block stays open as the module summary / game essence.
  if (index === 0) return true;

  // Map stage and inventory shell are already purpose-built layouts; their internal settings are handled by the module.
  if (CABINET_STATE.activeTab === "map" && panel.classList?.contains("map-reference-layout")) return true;
  if (CABINET_STATE.activeTab === "inventory" && panel.classList?.contains("inventory-ref-shell")) return true;

  return false;
}

function buildDisclosureSummary(panel, index) {
  const label = getPanelLabel(panel, index);
  return `
    <summary class="cabinet-ux-disclosure-summary">
      <span>${escapeHtml(label)}</span>
      <strong>Открыть</strong>
    </summary>
  `;
}

function applyCabinetProgressiveDisclosure(root) {
  if (!root) return;

  unwrapCabinetDisclosures(root);

  const compact = readCabinetCompactMode(CABINET_STATE.activeTab);
  root.classList.toggle("cabinet-ux-compact-mode", compact);

  const panels = collectCabinetAnchorPanels(root).filter((panel) => !panel.classList?.contains("cabinet-ux-toolbar"));

  if (shouldSkipProgressiveDisclosure()) {
    panels.forEach((panel, index) => {
      panel.classList.remove("cabinet-ux-secondary");
      if (!panel.id) panel.id = `cabinet-anchor-${CABINET_STATE.activeTab}-${index}`;
    });
    return;
  }

  panels.forEach((panel, index) => {
    if (!panel.id) {
      panel.id = `cabinet-anchor-${CABINET_STATE.activeTab}-${index}`;
    }

    const essential = isCabinetPanelEssential(panel, index);
    panel.classList.toggle("cabinet-ux-secondary", !essential);

    if (essential) return;

    const details = document.createElement("details");
    details.className = "cabinet-ux-disclosure";
    details.dataset.cabinetDisclosure = panel.id;
    details.dataset.cabinetAnchor = panel.id;
    if (!compact) details.open = true;

    const summaryWrapper = document.createElement("div");
    summaryWrapper.innerHTML = buildDisclosureSummary(panel, index).trim();
    const summary = summaryWrapper.firstElementChild;

    const content = document.createElement("div");
    content.className = "cabinet-ux-disclosure-content";

    panel.before(details);
    content.appendChild(panel);
    details.append(summary, content);
  });

  wrapCabinetConfigPanels(root);
}

function renderCabinetUxToolbar(root) {
  if (!root) return;

  root.querySelector(".cabinet-ux-toolbar")?.remove();
  if (shouldSkipCabinetUxToolbar()) return;

  const panels = collectCabinetAnchorPanels(root);
  const compact = readCabinetCompactMode(CABINET_STATE.activeTab);
  const toolbar = document.createElement("div");
  toolbar.className = "cabinet-ux-toolbar cabinet-ux-toolbar-clean";

  const anchors = panels.slice(0, 6).map((panel, index) => {
    if (!panel.id) panel.id = `cabinet-anchor-${CABINET_STATE.activeTab}-${index}`;
    return `
      <button type="button" class="cabinet-ux-anchor" data-cabinet-anchor-target="${escapeHtml(panel.id)}">
        ${escapeHtml(getPanelLabel(panel, index))}
      </button>
    `;
  }).join("");

  toolbar.innerHTML = `
    <div class="cabinet-ux-toolbar-main">
      <span class="cabinet-ux-toolbar-label">Навигация раздела</span>
      <button type="button" class="cabinet-ux-anchor cabinet-ux-collapse-toggle" data-cabinet-toggle-compact="1">
        ${compact ? "Открыть все шторки" : "Свернуть шторки"}
      </button>
    </div>
    <div class="cabinet-ux-toolbar-anchors">${anchors}</div>
  `;

  root.prepend(toolbar);
}

function bindCabinetUxToolbar(root) {
  if (!root || root.dataset.boundCabinetUxToolbar === "1") return;
  root.dataset.boundCabinetUxToolbar = "1";

  root.addEventListener("click", (event) => {
    const scrollBtn = event.target.closest("[data-cabinet-scroll]");
    if (scrollBtn) {
      const mode = scrollBtn.dataset.cabinetScroll;
      if (mode === "top" || mode === "bottom") {
        scrollCabinetEdge(mode);
      }
      return;
    }

    const anchorBtn = event.target.closest("[data-cabinet-anchor-target]");
    if (anchorBtn) {
      const target = getEl(anchorBtn.dataset.cabinetAnchorTarget || "");
      scrollCabinetTo(target);
      return;
    }

    const compactBtn = event.target.closest("[data-cabinet-toggle-compact]");
    if (compactBtn) {
      const next = !readCabinetCompactMode(CABINET_STATE.activeTab);
      writeCabinetCompactMode(CABINET_STATE.activeTab, next);
      finalizeCabinetActiveModule();
    }
  });

  root.querySelectorAll("details.cabinet-ux-disclosure, details.cabinet-ux-subdisclosure").forEach((details) => {
    const label = details.querySelector(".cabinet-ux-disclosure-summary strong");
    if (label) label.textContent = details.open ? "Скрыть" : "Открыть";
    if (details.dataset.boundDisclosureToggle === "1") return;
    details.dataset.boundDisclosureToggle = "1";
    details.addEventListener("toggle", () => {
      const nextLabel = details.querySelector(".cabinet-ux-disclosure-summary strong");
      if (nextLabel) nextLabel.textContent = details.open ? "Скрыть" : "Открыть";
    });
  });
}

function setCabinetFloatingNavVisible(nav, visible = true) {
  if (!nav) return;
  nav.classList.toggle("is-visible", Boolean(visible));
  nav.classList.toggle("is-idle-visible", Boolean(visible));
}

function renderCabinetFloatingScroll() {
  const modal = getEl("cabinetModal");
  if (!modal) return;

  let nav = modal.querySelector(".cabinet-floating-scroll");
  if (!nav) {
    nav = document.createElement("div");
    nav.className = "cabinet-floating-scroll cabinet-floating-scroll-clean cabinet-floating-scroll-bottom";
    nav.innerHTML = `
      <button type="button" data-cabinet-floating="top" title="К началу раздела" aria-label="К началу раздела">↑</button>
      <button type="button" data-cabinet-floating="bottom" title="В конец раздела" aria-label="В конец раздела">↓</button>
    `;
    modal.appendChild(nav);
  }

  const scroller = getCabinetScrollContainer();

  if (nav.dataset.boundFloatingScroll !== "1") {
    nav.dataset.boundFloatingScroll = "1";
    nav.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-cabinet-floating]");
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      setCabinetFloatingNavVisible(nav, true);
      scrollCabinetEdge(btn.dataset.cabinetFloating === "bottom" ? "bottom" : "top");
    });
  }

  if (scroller && scroller.dataset.boundCabinetBottomFloating !== "1") {
    scroller.dataset.boundCabinetBottomFloating = "1";
    scroller.addEventListener(
      "scroll",
      () => {
        window.clearTimeout(CABINET_RUNTIME.floatingNavTimer);
        window.clearTimeout(CABINET_RUNTIME.floatingNavHideTimer);
        nav.classList.add("is-scrolling");
        setCabinetFloatingNavVisible(nav, false);
        CABINET_RUNTIME.floatingNavTimer = window.setTimeout(() => {
          nav.classList.remove("is-scrolling");
          setCabinetFloatingNavVisible(nav, true);
          CABINET_RUNTIME.floatingNavHideTimer = window.setTimeout(() => {
            setCabinetFloatingNavVisible(nav, false);
          }, 2600);
        }, 520);
      },
      { passive: true }
    );
  }
}



function applyCabinetRound21Cleanup(root) {
  if (!root) return;
  root.classList.add("cabinet-round21-cleanup", `cabinet-round21-${CABINET_STATE.activeTab}`);
  const modal = getEl("cabinetModal");
  if (modal) {
    modal.dataset.round21Cleanup = "1";
    modal.dataset.activeCabinetTab = CABINET_STATE.activeTab;
  }
}

function finalizeCabinetActiveModule() {
  const root = getActiveCabinetSectionRoot();
  if (!root) return;

  window.setTimeout(() => {
    const activeRoot = getActiveCabinetSectionRoot();
    if (!activeRoot) return;
    applyCabinetRound21Cleanup(activeRoot);
    applyCabinetProgressiveDisclosure(activeRoot);
    renderCabinetUxToolbar(activeRoot);
    bindCabinetUxToolbar(activeRoot);
    renderCabinetFloatingScroll();
  }, 0);
}

// ------------------------------------------------------------
// 🚪 OPEN / CLOSE
// ------------------------------------------------------------
export async function openCabinet() {
  const modal = ensureCabinetStructure();
  if (!modal) return;

  try {
    const profile = await fetchProfile();
    if (profile && typeof profile === "object") {
      syncCurrentUserProfile(profile);
    }
  } catch (_) {}

  CABINET_STATE.role = getCurrentRole();
  CABINET_STATE.activeTab = readStoredCabinetActiveTab() || CABINET_STATE.activeTab || "myaccount";
  normalizeActiveTabForRole();
  persistCabinetActiveTab(CABINET_STATE.activeTab);
  renderCabinetHeader();
  renderCabinetTabs();
  bindCabinetTabs();
  bindCabinetActions();
  updateCabinetViewState(true);
  openModal(modal);
  void refreshCurrentCabinetTab().catch((error) => {
    console.error(error);
    showToast(error?.message || "Кабинет открыт с ошибкой загрузки модуля");
  });
}

export function closeCabinet() {
  const modal = getEl("cabinetModal");
  stopMasterRoomPolling();
  updateCabinetViewState(false);
  closeModal(modal);
}

// ------------------------------------------------------------
// 📑 TABS
// ------------------------------------------------------------
export async function switchCabinetTab(tabName, options = {}) {
  let requestedTable;
  if (tabName === "masterroom" && options?.sharedTableId) {
    const origin = CABINET_STATE.activeTab;
    const tables = await loadMasterRoomRuntime();
    if (origin !== CABINET_STATE.activeTab || !isCabinetOpen()) return;
    requestedTable = tables.find(t => String(t.sharedCombatId) === String(options.sharedTableId));
    if (!requestedTable) return showToast("Стол не найден в Мастер Руме. Проверьте код приглашения.");
  }
  CABINET_STATE.activeTab = String(tabName || "myaccount").trim() || "myaccount";
  normalizeActiveTabForRole();
  persistCabinetActiveTab(CABINET_STATE.activeTab);

  if (CABINET_STATE.activeTab !== "masterroom") {
    stopMasterRoomPolling();
  }
  tabName = CABINET_STATE.activeTab;

  updateCabinetViewState(isCabinetOpen());
  applyCabinetModalLayout();
  renderCabinetHeader();

  hideAllCabinetSections();

  const targetId = getSectionIdForTab(tabName);
  const target = getEl(targetId);
  if (target) target.classList.remove("tab-hidden");

  setActiveCabinetButton(tabName);

  if (tabName === "inventory") {
    renderCabinetInventory();
    return;
  }

  if (tabName === "myaccount") {
    await loadAccountModule();
    renderAccountModule();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "support") {
    loadSupportTickets();
    renderSupportTracker();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "project") {
    renderProjectSupportTab();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "lss") {
    await loadLSS();
    renderLSS();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "history") {
    await loadHistory();
    renderHistory();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "quests") {
    await loadQuests();
    renderQuests();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "map") {
    await loadMapData();
    renderMaps();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "bestiari") {
    await loadBestiari();
    renderBestiari();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "files") {
    await loadFiles();
    renderFiles();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "playernotes") {
    await loadPlayerNotes();
    renderNotes();
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "masterroom") {
    if (requestedTable) {
      selectMasterTableRuntime(requestedTable.id);
    } else {
      await loadMasterRoomRuntime();
      renderMasterRoomRuntime();
    }
    finalizeCabinetActiveModule();
    return;
  }

  if (tabName === "gmnotes") {
    await loadGmNotes();
    renderGmNotes();
    finalizeCabinetActiveModule();
  }
}

export function bindCabinetTabs() {
  document.querySelectorAll("[data-cabinet-tab]").forEach((btn) => {
    if (btn.dataset.boundCabinetTab === "1") return;
    btn.dataset.boundCabinetTab = "1";

    btn.addEventListener("click", async () => {
      const tabName = btn.dataset.cabinetTab;
      await switchCabinetTab(tabName);
    });
  });
}

// ------------------------------------------------------------
// 🔘 ACTIONS
// ------------------------------------------------------------
function isCabinetOpen() {
  const modal = getEl("cabinetModal");
  if (!modal) return false;
  return modal.style.display === "block" || !modal.classList.contains("hidden");
}

function normalizeActiveTabForRole() {
  const visible = getVisibleTabsByRole(CABINET_STATE.role).map((tab) => tab.key);
  if (!visible.includes(CABINET_STATE.activeTab)) {
    CABINET_STATE.activeTab = "myaccount";
  }
  persistCabinetActiveTab(CABINET_STATE.activeTab);
}

async function refreshCurrentCabinetTab() {
  if (CABINET_RUNTIME.refreshing) {
    CABINET_RUNTIME.pendingRefresh = true;
    return;
  }

  CABINET_RUNTIME.refreshing = true;
  try {
    await switchCabinetTab(CABINET_STATE.activeTab);
  } finally {
    CABINET_RUNTIME.refreshing = false;
    if (CABINET_RUNTIME.pendingRefresh) {
      CABINET_RUNTIME.pendingRefresh = false;
      await refreshCurrentCabinetTab();
    }
  }
}

async function syncCabinetUiFromRoleChange() {
  const nextRole = getCurrentRole();
  const roleChanged = CABINET_STATE.role !== nextRole;
  CABINET_STATE.role = nextRole;

  normalizeActiveTabForRole();
  renderCabinetHeader();
  renderCabinetTabs();
  bindCabinetTabs();

  if (isCabinetOpen() || roleChanged) {
    await refreshCurrentCabinetTab();
  }
}

export function bindCabinetActions() {
  const modal = getEl("cabinetModal");
  const closeBtn = modal?.querySelector(".close");

  if (closeBtn && closeBtn.dataset.boundCabinetClose !== "1") {
    closeBtn.dataset.boundCabinetClose = "1";
    closeBtn.addEventListener("click", () => closeCabinet());
  }

  if (modal && modal.dataset.boundCabinetRoleSync !== "1") {
    modal.dataset.boundCabinetRoleSync = "1";

    window.addEventListener("dnd:role:changed", async () => {
      await syncCabinetUiFromRoleChange();
    });

    window.addEventListener("dnd:app:state-synced", async () => {
      if (!isCabinetOpen()) return;

      if (CABINET_STATE.activeTab === "inventory") {
        renderCabinetInventory();
        return;
      }

      if (CABINET_STATE.activeTab === "map") {
        await loadMapData();
        renderMaps();
        return;
      }

      if (CABINET_STATE.activeTab === "bestiari") {
        await loadBestiari();
        renderBestiari();
        return;
      }

      if (CABINET_STATE.activeTab === "masterroom") {
        await loadMasterRoomRuntime();
        renderMasterRoomRuntime();
        return;
      }

      if (CABINET_STATE.activeTab === "lss") {
        await loadLSS();
        renderLSS();
      }
    });
  }
}

export async function loadCabinetAll() {
  CABINET_STATE.role = getCurrentRole();
  CABINET_STATE.activeTab = readStoredCabinetActiveTab() || CABINET_STATE.activeTab || "myaccount";
  normalizeActiveTabForRole();

  renderCabinetHeader();
  renderCabinetTabs();
  bindCabinetTabs();

  renderCabinetInventory();
  await loadAccountModule();
  renderAccountModule();
  renderProjectSupportTab();

  await loadLSS();
  renderLSS();

  await loadHistory();
  renderHistory();

  await loadQuests();
  renderQuests();

  await loadMapData();
  renderMaps();

  await loadBestiari();
  renderBestiari();

  await loadPlayerNotes();
  renderNotes();

  await loadFiles();
  renderFiles();

  if (CABINET_STATE.role === "gm") {
    await loadMasterRoomRuntime();
    renderMasterRoomRuntime();
    await loadGmNotes();
  }
  renderGmNotes();
}

export function initCabinet() {
  const modal = ensureCabinetStructure();
  if (!modal) return;

  CABINET_STATE.role = getCurrentRole();
  CABINET_STATE.activeTab = readStoredCabinetActiveTab() || CABINET_STATE.activeTab || "myaccount";
  normalizeActiveTabForRole();

  renderCabinetHeader();
  renderCabinetTabs();
  renderCabinetInventory();
  renderBestiari();
  renderFiles();
  if (CABINET_STATE.role === "gm") {
    void initMasterRoomRuntime();
  }
  renderAccountModule();
  renderGmNotes();

  bindCabinetTabs();
  bindCabinetActions();

  if (!modal.dataset.boundCabinetOverlay) {
    modal.dataset.boundCabinetOverlay = "1";
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        closeCabinet();
      }
    });
  }

  CABINET_STATE.initialized = true;
}

// ------------------------------------------------------------
// 🌉 LEGACY BRIDGE
// ------------------------------------------------------------
window.cabinetModule = {
  openCabinet,
  closeCabinet,
  switchCabinetTab,
  loadCabinetAll,
  initCabinet,
};
