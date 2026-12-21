import {lineageChoices,languages,kits,backgrounds,rangerWeapons,grantedSpells} from "./modules/startingChoices.js";
import { findRule } from "./modules/ruleTerms.js";
// ============================================================
// frontend/js/longstoryshort.js
// Long Story Short (LSS)
// Round 24: structured multiclass progression, combined spell slots and per-class resources.
// External spell ObjectIds are preserved, readable names are restored from the sheet,
// and our parsed spell datasets can be searched/added directly to the character.
// Raw Mongo-like IDs are never shown as spell names.
// - просмотр персонажа
// - импорт JSON / файла
// - локальное сохранение
// - базовое редактирование полей
// - явная загрузка фото: ссылка + локальный файл
// - история отделена и больше не смешивается с LSS
// ============================================================

import { ruleLabel, ruleText, SKILL_LABELS, SKILL_BASE_STATS, skillLabel as renderSkillLabel } from "./modules/ruleGlossary.js";
import {
  apiPost, apiGet, apiDelete,
  fetchAccount,
  updateAccount,
} from "./api.js";

export const LSS_MODULE_VERSION = "longstoryshort-v24-multiclass-schema-slots-resources";

// ------------------------------------------------------------
// 🌐 STATE
// ------------------------------------------------------------
const LSS_STATE = {
  raw: null,
  profile: null,
  source: "empty",
  characterPool: [],
  selectedCharacterId: "",
  importPanelOpen: false,
  editPanelOpen: false,
  activeTab: "overview",
  constructorMode: "quick",
  dicePanelOpen: false,
  diceType: "d20",
  lastRoll: null,
  constructorRules: null,
  constructorRulesStatus: "fallback",
  constructorRulesSource: "встроенный fallback",
  constructorRulesLoadedAt: null,
  constructorFeats: [],
  constructorFeatsStatus: "fallback",
  constructorFeatsSource: "не загружено",
  parsedSpellCatalog: [],
  parsedSpellCatalogStatus: "idle",
  parsedSpellCatalogSource: "",
  parsedSpellCatalogLoadedAt: null,
  spellCatalogQuery: "",
  spellCatalogLimit: 36,
  itemCatalog: [],
  itemCatalogStatus: "idle",
  itemCatalogSources: [],
  itemCatalogLoadedAt: null,
  itemCatalogQuery: "",
  itemCatalogCategory: "all",
  itemCatalogLimit: 36,
  quickAppliedAbilityBonusKey: "",
  quickAppliedAbilityBonusRecord: null,
  lastCompileReport: null,
  externalSpellBridge: {
    status: "idle",
    source: "",
    externalCount: 0,
    resolvedCount: 0,
    hintCount: 0,
    unresolvedIds: [],
  },
};

// ------------------------------------------------------------
// 🧰 HELPERS
// ------------------------------------------------------------
function getToken() {
  return localStorage.getItem("token") || "";
}

function getHeaders() {
  const token = getToken();
  const headers = {};

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}

function getSection(id) {
  return document.getElementById(id);
}

function safe(value, fallback = "—") {
  if (value === null || value === undefined || value === "") return fallback;
  return value;
}

function safeText(value, fallback = "") {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function safeParseJsonArray(value, fallback = []) {
  if (Array.isArray(value)) return value;
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value, min = null, max = null, fallback = 0) {
  let n = toNumber(value, fallback);
  if (min !== null && min !== undefined) n = Math.max(Number(min), n);
  if (max !== null && max !== undefined) n = Math.min(Number(max), n);
  return n;
}

function sanitizePlainText(value, options = {}) {
  const max = options.max ?? 80;
  const allowNumbers = options.allowNumbers !== false;
  const allowPunctuation = options.allowPunctuation !== false;
  let text = String(value ?? "")
    .replace(/[<>`{}\[\]\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!allowNumbers) text = text.replace(/[0-9]/g, "");
  if (!allowPunctuation) text = text.replace(/[!?@#$%^&*_+=|~;:,.\/]/g, "");
  return text.slice(0, max);
}

function sanitizeNumericText(value, options = {}) {
  const min = options.min ?? null;
  const max = options.max ?? null;
  const fallback = options.fallback ?? 0;
  const integer = options.integer !== false;
  let raw = String(value ?? "").replace(/[^0-9+\-.]/g, "");
  if (integer) raw = raw.replace(/(?!^)[+\-]/g, "").replace(/\..*$/, "");
  const n = clampNumber(raw, min, max, fallback);
  return integer ? String(Math.trunc(n)) : String(n);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showToast(message) {
  if (typeof window.showToast === "function") {
    window.showToast(message);
    return;
  }
  console.log(message);
}


const LSS_CONSTRUCTOR_RULES_URLS = [
  "static/data/lss_constructor_rules.json",
  "/static/data/lss_constructor_rules.json",
  "frontend/static/data/lss_constructor_rules.json",
];

const LSS_FEATS_URLS = [
  "static/data/feats_bestiari_preview.json",
  "/static/data/feats_bestiari_preview.json",
  "frontend/static/data/feats_bestiari_preview.json",
];

// Our parsed spell sources. The first existing/valid file wins.
// spells_bestiari_preview.json is the source already used by the rules builder;
// spells.master.json is supported for the later canonical pipeline.
const LSS_PARSED_SPELL_URLS = [
  "static/data/spells.master.json",
  "/static/data/spells.master.json",
  "frontend/static/data/spells.master.json",
  "static/data/spells_bestiari_preview.json",
  "/static/data/spells_bestiari_preview.json",
  "frontend/static/data/spells_bestiari_preview.json",
  "static/data/spells_master.json",
  "/static/data/spells_master.json",
  "frontend/static/data/spells_master.json",
];

// Каталоги предметов уже лежат в проекте после парсинга. Загружаем оба семейства:
// базовое PHB-снаряжение и магические предметы dnd.su. Каждый источник ищется
// по тем же трём путям, что и остальные static-data, поэтому модуль работает
// и в контейнере, и при локальном открытии фронтенда.
const LSS_ITEM_CATALOG_GROUPS = [
  {
    kind: "phb",
    label: "PHB 2014",
    urls: [
      "static/data/phb_items_bestiari_preview.json",
      "/static/data/phb_items_bestiari_preview.json",
      "frontend/static/data/phb_items_bestiari_preview.json",
    ],
  },
  {
    kind: "magic",
    label: "dnd.su magic items",
    urls: [
      "static/data/dndsu_magic_items_bestiari_preview.json",
      "/static/data/dndsu_magic_items_bestiari_preview.json",
      "frontend/static/data/dndsu_magic_items_bestiari_preview.json",
    ],
  },
];

let LSS_CONSTRUCTOR_RULES_LOAD_PROMISE = null;
let LSS_FEATS_LOAD_PROMISE = null;
let LSS_PARSED_SPELL_LOAD_PROMISE = null;
let LSS_ITEM_CATALOG_LOAD_PROMISE = null;
let LSS_SPELL_INDEX_CACHE = null;
let LSS_ITEM_INDEX_CACHE = null;
let LSS_SPELL_SEARCH_TIMER = null;
let LSS_ITEM_SEARCH_TIMER = null;

function validateLssConstructorRules(data) {
  return Boolean(
    data &&
    typeof data === "object" &&
    data.classes &&
    typeof data.classes === "object" &&
    data.races &&
    typeof data.races === "object" &&
    data.backgrounds &&
    typeof data.backgrounds === "object"
  );
}

async function loadLssConstructorRules() {
  if (LSS_CONSTRUCTOR_RULES_LOAD_PROMISE) return LSS_CONSTRUCTOR_RULES_LOAD_PROMISE;

  LSS_CONSTRUCTOR_RULES_LOAD_PROMISE = (async () => {
    LSS_STATE.constructorRulesStatus = "loading";

    for (const url of LSS_CONSTRUCTOR_RULES_URLS) {
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) continue;
        const data = await response.json();
        if (!validateLssConstructorRules(data)) continue;

        LSS_STATE.constructorRules = data;
        LSS_STATE.constructorRulesStatus = "loaded";
        LSS_STATE.constructorRulesSource = url;
        LSS_STATE.constructorRulesLoadedAt = new Date().toISOString();
        return data;
      } catch (err) {
        // LSS не должен падать, если rules-json ещё не собран или лежит по другому пути.
      }
    }

    LSS_STATE.constructorRules = null;
    LSS_STATE.constructorRulesStatus = "fallback";
    LSS_STATE.constructorRulesSource = "встроенный fallback";
    LSS_STATE.constructorRulesLoadedAt = null;
    return null;
  })();

  return LSS_CONSTRUCTOR_RULES_LOAD_PROMISE;
}

async function ensureLssConstructorRulesLoaded() {
  return loadLssConstructorRules();
}



function looksLikeParsedSpell(entry) {
  if (!entry || typeof entry !== "object") return false;
  const data = entry.spell_data && typeof entry.spell_data === "object" ? entry.spell_data : entry;
  const name = data.ru_name || data.name || data.title || entry.title || data.en_name;
  return Boolean(name && (data.level !== undefined || data.school || data.casting_time || data.classes || entry.mechanics));
}

function flattenParsedSpellPayload(payload) {
  const candidates = [
    payload?.spells,
    payload?.entries,
    payload?.items,
    payload?.results,
    payload?.data?.spells,
    payload?.data?.entries,
    payload?.data?.items,
    payload?.data,
    payload,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (Array.isArray(candidate)) {
      const list = candidate.filter(looksLikeParsedSpell);
      if (list.length) return list;
    }
    if (typeof candidate === "object") {
      const list = Object.entries(candidate)
        .map(([key, value]) => value && typeof value === "object" ? { __catalogKey: key, ...value } : null)
        .filter(looksLikeParsedSpell);
      if (list.length) return list;
    }
  }
  return [];
}

function normalizeParsedSpellSourceEntry(entry = {}, index = 0) {
  const data = entry.spell_data && typeof entry.spell_data === "object" ? entry.spell_data : entry;
  const mechanics = entry.mechanics && typeof entry.mechanics === "object" ? entry.mechanics : {};
  const components = data.components && typeof data.components === "object" ? data.components : {};
  const id = String(data.id || entry.id || entry._id || entry.__catalogKey || `parsed-spell-${index}`).trim();
  const name = safeText(data.ru_name || data.name || entry.title || data.title || data.label || data.en_name, "").trim();
  if (!name) return null;
  return {
    ...entry,
    ...data,
    id,
    ru_name: name,
    en_name: safeText(data.en_name || entry.en_name || entry.enName, ""),
    level: data.level ?? data.circle ?? data.spell_level ?? 0,
    school: data.school || data.school_ru || "",
    casting_time: data.casting_time || data.castingTime || data.time || "",
    range: data.range || data.distance || "",
    duration: data.duration || "",
    components_display: data.components_display || components.display || "",
    components,
    concentration: Boolean(data.concentration),
    ritual: Boolean(data.ritual),
    classes: normalizeArray(data.classes || mechanics.classes || []),
    subclasses: normalizeArray(data.subclasses || mechanics.subclasses || []),
    damage_types: normalizeArray(mechanics.damage_types || data.damage_types || []),
    conditions: normalizeArray(mechanics.conditions || data.conditions || []),
    saving_throws: normalizeArray(mechanics.saving_throws || data.saving_throws || []),
    summary: safeText(entry.summary || mechanics.short_rules || data.summary || data.description, ""),
    source: data.source || entry.source || "parsed-spells",
    source_url: entry.source_url || data.source_url || "",
    source_kind: "parsed-spell-catalog",
  };
}

async function loadLssParsedSpellCatalog() {
  if (LSS_PARSED_SPELL_LOAD_PROMISE) return LSS_PARSED_SPELL_LOAD_PROMISE;
  LSS_PARSED_SPELL_LOAD_PROMISE = (async () => {
    LSS_STATE.parsedSpellCatalogStatus = "loading";
    for (const url of LSS_PARSED_SPELL_URLS) {
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) continue;
        const payload = await response.json();
        const entries = flattenParsedSpellPayload(payload)
          .map(normalizeParsedSpellSourceEntry)
          .filter(Boolean);
        if (!entries.length) continue;
        LSS_STATE.parsedSpellCatalog = entries;
        LSS_STATE.parsedSpellCatalogStatus = "loaded";
        LSS_STATE.parsedSpellCatalogSource = url;
        LSS_STATE.parsedSpellCatalogLoadedAt = new Date().toISOString();
        LSS_SPELL_INDEX_CACHE = null;
        return entries;
      } catch (_) {
        // Try the next known path. LSS remains usable without the optional full catalog.
      }
    }
    // Compact rules still contain our parsed spell subset, so this is a grounded fallback.
    const rulesEntries = asSpellCatalogEntries(LSS_STATE.constructorRules?.spells)
      .map(normalizeParsedSpellSourceEntry)
      .filter(Boolean);
    LSS_STATE.parsedSpellCatalog = rulesEntries;
    LSS_STATE.parsedSpellCatalogStatus = rulesEntries.length ? "rules-fallback" : "missing";
    LSS_STATE.parsedSpellCatalogSource = rulesEntries.length ? (LSS_STATE.constructorRulesSource || "lss_constructor_rules.json") : "каталог не найден";
    LSS_STATE.parsedSpellCatalogLoadedAt = rulesEntries.length ? new Date().toISOString() : null;
    LSS_SPELL_INDEX_CACHE = null;
    return rulesEntries;
  })();
  return LSS_PARSED_SPELL_LOAD_PROMISE;
}

async function ensureLssParsedSpellCatalogLoaded() {
  return loadLssParsedSpellCatalog();
}

// ------------------------------------------------------------
// 🎒 PARSED ITEM CATALOGS
// ------------------------------------------------------------
function looksLikeParsedItem(entry) {
  if (!entry || typeof entry !== "object") return false;
  const name = entry.ru_name || entry.name?.ru || entry.name || entry.title || entry.label || entry.name_en;
  return Boolean(name && (entry.entity_type === "item" || entry.type === "item" || entry.kind === "magic_item" || entry.weapon || entry.armor || entry.equip));
}

function flattenParsedItemPayload(payload) {
  const candidates = [
    payload?.items,
    payload?.entries,
    payload?.results,
    payload?.data?.items,
    payload?.data?.entries,
    payload?.data,
    payload,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (Array.isArray(candidate)) {
      const list = candidate.filter(looksLikeParsedItem);
      if (list.length) return list;
    }
    if (typeof candidate === "object") {
      const list = Object.entries(candidate)
        .map(([key, value]) => value && typeof value === "object" ? { __catalogKey: key, ...value } : null)
        .filter(looksLikeParsedItem);
      if (list.length) return list;
    }
  }
  return [];
}

function normalizeLssItemSlot(value, item = null) {
  const raw = String(value || "").toLowerCase().trim();
  const map = {
    body: "body", armor: "body", chest: "body", torso: "body",
    main_hand: "main_hand", mainhand: "main_hand", weapon: "main_hand",
    off_hand: "off_hand", offhand: "off_hand", shield: "off_hand",
    head: "head", helmet: "head",
    neck: "neck", amulet: "neck",
    cloak: "cloak", back: "cloak",
    hands: "hands", gloves: "hands",
    feet: "feet", boots: "feet",
    ring: "ring", finger: "ring",
    belt: "belt", waist: "belt",
    accessory: "accessory", wondrous: "accessory",
  };
  if (map[raw]) return map[raw];
  const name = String(item?.name || item?.ru_name || item?.title || "").toLowerCase();
  const category = `${item?.ui_category || ""} ${item?.display_group || ""} ${item?.source_category || ""}`.toLowerCase();
  if (/щит/.test(name) || /щит/.test(category)) return "off_hand";
  if (item?.armor && !/щит/.test(name)) return "body";
  if (item?.weapon) return "main_hand";
  if (/амулет|ожерель|медальон|талисман/.test(name)) return "neck";
  if (/кольц/.test(name)) return "ring";
  if (/плащ|мантия|накидк/.test(name)) return "cloak";
  if (/сапог|ботин|обув/.test(name)) return "feet";
  if (/перчат|рукавиц/.test(name)) return "hands";
  if (/шлем|шапк|корон|обод/.test(name)) return "head";
  if (/пояс|ремень/.test(name)) return "belt";
  return item?.equip?.equippable || item?.attunement_required ? "accessory" : "inventory";
}

function normalizeParsedItemSourceEntry(entry = {}, index = 0, sourceKind = "parsed-item") {
  const nameObject = entry.name && typeof entry.name === "object" ? entry.name : {};
  const name = safeText(entry.ru_name || nameObject.ru || entry.name || entry.title || entry.label || entry.name_en, "").trim();
  if (!name) return null;
  const id = String(entry.id || entry._id || entry.slug || entry.__catalogKey || `parsed-item-${index}`).trim();
  const mechanics = entry.mechanics && typeof entry.mechanics === "object" && !Array.isArray(entry.mechanics)
    ? entry.mechanics
    : {};
  const equip = entry.equip && typeof entry.equip === "object" ? entry.equip : {};
  const charges = mechanics.charges && typeof mechanics.charges === "object" ? mechanics.charges : null;
  const slot = normalizeLssItemSlot(equip.slot, { ...entry, name });
  return {
    ...entry,
    id,
    catalog_id: id,
    name,
    ru_name: name,
    en_name: safeText(entry.en_name || nameObject.en || entry.name_en, ""),
    ui_category: safeText(entry.ui_category || entry.category_label || entry.category || "Остальное", "Остальное"),
    display_group: safeText(entry.display_group || entry.source_category || entry.item_subtype || "Предмет", "Предмет"),
    item_subtype: safeText(entry.item_subtype || "", ""),
    rarity: safeText(entry.rarity || "common", "common"),
    rarity_display: safeText(entry.rarity_display || entry.rarity || "Обычный", "Обычный"),
    is_magic: Boolean(entry.is_magic || entry.flags?.magical || entry.kind === "magic_item" || sourceKind === "magic"),
    attunement_required: Boolean(entry.attunement_required),
    source_family: safeText(entry.source_family || sourceKind, sourceKind),
    source_code: safeText(entry.source_code || "", ""),
    source_url: safeText(entry.source_url || "", ""),
    summary: safeText(entry.summary || "", ""),
    description: safeText(entry.description || entry.summary || "", ""),
    mechanics,
    equip: {
      ...equip,
      equippable: Boolean(equip.equippable || entry.weapon || entry.armor || entry.attunement_required || slot !== "inventory"),
      slot,
      requires_proficiency: Boolean(equip.requires_proficiency),
      proficiency_group: safeText(equip.proficiency_group || entry.weapon?.proficiency_group || "", ""),
    },
    armor: entry.armor && typeof entry.armor === "object" ? entry.armor : null,
    weapon: entry.weapon && typeof entry.weapon === "object" ? entry.weapon : null,
    use: entry.use && typeof entry.use === "object" ? entry.use : null,
    flags: entry.flags && typeof entry.flags === "object" ? entry.flags : {},
    review: entry.review && typeof entry.review === "object" ? entry.review : {},
    tags: normalizeArray(entry.tags || []),
    charges: charges ? {
      current: toNumber(charges.current, toNumber(charges.max, 0)),
      max: toNumber(charges.max, toNumber(charges.current, 0)),
      recharge: safeText(charges.recharge || "", ""),
      raw: safeText(charges.raw || "", ""),
    } : null,
    source_kind: sourceKind,
  };
}

function compactLssItemSnapshot(item) {
  if (!item) return null;
  return {
    id: item.id,
    ...(item.weight?.lb != null ? { weight_lb: item.weight.lb } : item.weight_lb != null ? { weight_lb: item.weight_lb } : {}),
    catalog_id: item.catalog_id || item.id,
    name: item.name,
    ru_name: item.ru_name || item.name,
    en_name: item.en_name || "",
    ui_category: item.ui_category || "Остальное",
    display_group: item.display_group || "Предмет",
    item_subtype: item.item_subtype || "",
    rarity: item.rarity || "common",
    rarity_display: item.rarity_display || item.rarity || "Обычный",
    is_magic: Boolean(item.is_magic),
    attunement_required: Boolean(item.attunement_required),
    source_family: item.source_family || "",
    source_code: item.source_code || "",
    source_url: item.source_url || "",
    summary: String(item.summary || "").slice(0, 1200),
    description: String(item.description || "").slice(0, 3000),
    mechanics: cloneData(item.mechanics || {}),
    equip: cloneData(item.equip || {}),
    armor: cloneData(item.armor || null),
    weapon: cloneData(item.weapon || null),
    use: cloneData(item.use || null),
    flags: cloneData(item.flags || {}),
    review: cloneData(item.review || {}),
    tags: normalizeArray(item.tags || []),
    charges: cloneData(item.charges || null),
    source_kind: item.source_kind || "parsed-item",
  };
}

async function loadLssItemCatalog() {
  if (LSS_ITEM_CATALOG_LOAD_PROMISE) return LSS_ITEM_CATALOG_LOAD_PROMISE;
  LSS_ITEM_CATALOG_LOAD_PROMISE = (async () => {
    LSS_STATE.itemCatalogStatus = "loading";
    const merged = new Map();
    const loadedSources = [];
    for (const group of LSS_ITEM_CATALOG_GROUPS) {
      let loadedGroup = false;
      for (const url of group.urls) {
        try {
          const response = await fetch(url, { cache: "no-store" });
          if (!response.ok) continue;
          const payload = await response.json();
          const entries = flattenParsedItemPayload(payload)
            .map((entry, index) => normalizeParsedItemSourceEntry(entry, index, group.kind))
            .filter(Boolean);
          if (!entries.length) continue;
          entries.forEach((item) => merged.set(String(item.id), item));
          loadedSources.push({ kind: group.kind, label: group.label, url, count: entries.length });
          loadedGroup = true;
          break;
        } catch (_) {
          // Пробуем следующий известный static-путь.
        }
      }
      if (!loadedGroup) loadedSources.push({ kind: group.kind, label: group.label, url: "", count: 0 });
    }
    LSS_STATE.itemCatalog = Array.from(merged.values()).sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"));
    LSS_STATE.itemCatalogSources = loadedSources;
    LSS_STATE.itemCatalogStatus = LSS_STATE.itemCatalog.length ? "loaded" : "missing";
    LSS_STATE.itemCatalogLoadedAt = LSS_STATE.itemCatalog.length ? new Date().toISOString() : null;
    LSS_ITEM_INDEX_CACHE = null;
    return LSS_STATE.itemCatalog;
  })();
  return LSS_ITEM_CATALOG_LOAD_PROMISE;
}

async function ensureLssItemCatalogLoaded() {
  return loadLssItemCatalog();
}

function getLssItemCatalogIndex() {
  if (LSS_ITEM_INDEX_CACHE) return LSS_ITEM_INDEX_CACHE;
  const byId = new Map();
  const entries = normalizeArray(LSS_STATE.itemCatalog || []);
  entries.forEach((item) => {
    [item.id, item.catalog_id].filter(Boolean).forEach((id) => byId.set(String(id), item));
  });
  LSS_ITEM_INDEX_CACHE = { entries, byId };
  return LSS_ITEM_INDEX_CACHE;
}

function findLssCatalogItem(itemId) {
  return getLssItemCatalogIndex().byId.get(String(itemId || "")) || null;
}

// ------------------------------------------------------------
// 🔗 ORIGINAL LSS SPELL-ID BRIDGE
// ------------------------------------------------------------
// Original Long Story Short exports may keep only Mongo-like spell IDs in the
// outer `spells.prepared/book` block. The exported character body contains slots,
// but often no expanded cards. We resolve only against grounded local data:
// 1) direct/legacy IDs from lss_constructor_rules.json;
// 2) an optional user map in localStorage;
// 3) exact spell-name hints preserved in rich-text blocks.
// Unknown IDs stay in bridge diagnostics and are not rendered as fake names.
const LSS_EXTERNAL_SPELL_MAP_STORAGE_KEY = "dnd_trader_lss_external_spell_map";

function normalizeLssSpellLookup(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»„“”\"'`]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isOriginalLssSpellObjectId(value) {
  return /^[a-f\d]{24}$/i.test(String(value || "").trim());
}

function asSpellCatalogEntries(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "object") return Object.values(value).filter((item) => item && typeof item === "object");
  return [];
}

function collectLssSpellAliasIds(spell = {}) {
  const out = [];
  const push = (value) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach(push);
      return;
    }
    if (typeof value === "object") {
      [value.id, value._id, value.value, value.key, value.external_id, value.lss_id].forEach(push);
      return;
    }
    const text = String(value).trim();
    if (text && !out.includes(text)) out.push(text);
  };
  [
    spell.id,
    spell._id,
    spell.spell_id,
    spell.external_id,
    spell.externalId,
    spell.lss_id,
    spell.lssId,
    spell.mongo_id,
    spell.mongoId,
    spell.legacy_id,
    spell.legacyId,
    spell.legacy_ids,
    spell.legacyIds,
    spell.external_ids,
    spell.externalIds,
    spell.alias_ids,
    spell.aliasIds,
    spell.aliases,
    spell.source_ids,
    spell.sourceIds,
  ].forEach(push);
  return out;
}

function getLssSpellCatalogIndexes() {
  const rules = LSS_STATE.constructorRules;
  const parsed = Array.isArray(LSS_STATE.parsedSpellCatalog) ? LSS_STATE.parsedSpellCatalog : [];
  if (LSS_SPELL_INDEX_CACHE?.rules === rules && LSS_SPELL_INDEX_CACHE?.parsed === parsed) return LSS_SPELL_INDEX_CACHE;

  const rulesEntries = asSpellCatalogEntries(rules?.spells).map(normalizeParsedSpellSourceEntry).filter(Boolean);
  const entries = [];
  const dedupe = new Map();
  [...rulesEntries, ...parsed].forEach((spell) => {
    const key = String(spell.id || normalizeLssSpellLookup(spell.ru_name || spell.name || spell.en_name));
    if (!key) return;
    const previous = dedupe.get(key);
    // Prefer the richer parsed master/preview entry over the compact rules copy.
    dedupe.set(key, previous ? { ...previous, ...spell } : spell);
  });
  entries.push(...dedupe.values());

  const byId = new Map();
  const byName = new Map();
  entries.forEach((spell) => {
    collectLssSpellAliasIds(spell).forEach((id) => byId.set(String(id), spell));
    [spell.ru_name, spell.name, spell.title, spell.label, spell.en_name, spell.enName]
      .map(normalizeLssSpellLookup)
      .filter(Boolean)
      .forEach((name) => byName.set(name, spell));
  });

  const sources = [
    parsed.length ? LSS_STATE.parsedSpellCatalogSource : "",
    rulesEntries.length ? (LSS_STATE.constructorRulesSource || "lss_constructor_rules.json") : "",
  ].filter(Boolean);
  LSS_SPELL_INDEX_CACHE = {
    rules,
    parsed,
    entries,
    byId,
    byName,
    source: sources.join(" + ") || "каталог заклинаний не загружен",
  };
  return LSS_SPELL_INDEX_CACHE;
}

function findCatalogSpellByHint(indexes, hint) {
  const lookup = normalizeLssSpellLookup(hint?.lookup || hint?.name || hint);
  if (!lookup) return null;
  const exact = indexes.byName.get(lookup);
  if (exact) return exact;
  const candidates = indexes.entries.filter((spell) => {
    const names = [spell.ru_name, spell.name, spell.title, spell.en_name].map(normalizeLssSpellLookup).filter(Boolean);
    return names.some((name) => name === lookup || (lookup.length >= 5 && (name.startsWith(lookup) || lookup.startsWith(name))));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function readExternalLssSpellMap(profile = {}) {
  const result = {};
  const merge = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    Object.entries(value).forEach(([externalId, target]) => {
      const key = String(externalId || "").trim();
      if (key && target !== null && target !== undefined && target !== "") result[key] = target;
    });
  };
  merge(profile?.spellsMeta?.externalResolved);
  merge(profile?.spellsMeta?.external_resolved);
  merge(profile?.externalSpellMap);
  merge(profile?.__lssRoot?.spells?.externalResolved);
  try {
    const stored = JSON.parse(localStorage.getItem(LSS_EXTERNAL_SPELL_MAP_STORAGE_KEY) || "{}");
    merge(stored);
  } catch (_) {}
  return result;
}

function getRichTextPlainLines(node, options = {}) {
  const onlyMarked = options.onlyMarked || "";
  const lines = [];
  const walk = (value, current = []) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, current));
      return;
    }
    if (typeof value !== "object") return;
    const marks = Array.isArray(value.marks) ? value.marks.map((mark) => String(mark?.type || "")) : [];
    if (value.type === "text" && value.text) {
      if (!onlyMarked || marks.includes(onlyMarked)) current.push(String(value.text));
    }
    if (Array.isArray(value.content)) {
      const local = [];
      value.content.forEach((item) => walk(item, local));
      const text = local.join("").replace(/\s+/g, " ").trim();
      if (text && ["paragraph", "listItem", "heading"].includes(String(value.type || ""))) lines.push(text);
      if (text && !["paragraph", "listItem", "heading"].includes(String(value.type || ""))) current.push(text);
    }
  };
  walk(node, []);
  return Array.from(new Set(lines.map((line) => line.trim()).filter(Boolean)));
}

function getRichTextMarkedTexts(node, markType = "italic") {
  const out = [];
  const walk = (value) => {
    if (!value) return;
    if (Array.isArray(value)) return value.forEach(walk);
    if (typeof value !== "object") return;
    const marks = Array.isArray(value.marks) ? value.marks.map((mark) => String(mark?.type || "")) : [];
    if (value.type === "text" && value.text && marks.includes(markType)) {
      const text = String(value.text).replace(/\s+/g, " ").trim();
      if (text && !out.includes(text)) out.push(text);
    }
    if (Array.isArray(value.content)) value.content.forEach(walk);
  };
  walk(node);
  return out;
}

function getOriginalLssSpellNameHints(profile = {}) {
  const textBlocks = profile?.text && typeof profile.text === "object" ? profile.text : {};
  const hints = [];
  const push = (name, level = null, source = "text") => {
    const cleaned = String(name || "")
      .replace(/^[-–—•\s]+/, "")
      .replace(/\s+[-–—:].*$/, "")
      .replace(/\s+/g, " ")
      .trim();
    const lookup = normalizeLssSpellLookup(cleaned);
    if (!lookup || cleaned.length < 2 || cleaned.length > 90) return;
    // In prose blocks a lowercase italic fragment is usually a reference
    // (for example “огненного шара”), not another spell owned by the character.
    if (source === "text.attacks" && /^[а-яёa-z]/.test(cleaned)) return;
    if (!hints.some((item) => item.lookup === lookup)) hints.push({ name: cleaned, lookup, level, source });
  };

  Object.entries(textBlocks).forEach(([key, block]) => {
    const match = String(key).match(/^spells-level-(\d+)$/i);
    if (!match) return;
    const level = Number(match[1]);
    const doc = block?.value?.data || block?.data || block;
    getRichTextPlainLines(doc).forEach((line) => push(line, level, key));
  });

  // Old/original sheets often kept a readable personal spell list in the
  // "attacks" text block even when card mode exported only ObjectIds.
  const attacksDoc = textBlocks?.attacks?.value?.data || textBlocks?.attacks?.data || textBlocks?.attacks;
  getRichTextMarkedTexts(attacksDoc, "italic").forEach((line) => push(line, null, "text.attacks"));

  return hints.slice(0, 48);
}

function normalizeCatalogSpellForLss(spell = {}, options = {}) {
  const externalId = String(options.externalId || spell.external_id || spell.id || spell._id || "").trim();
  const level = Math.max(0, toNumber(options.level ?? spell.level ?? spell.circle ?? spell.spell_level, 0));
  const name = safeText(spell.ru_name || spell.name || spell.title || spell.label || spell.en_name, "Заклинание");
  const damageTypes = Array.isArray(spell.damage_types) ? spell.damage_types.join(", ") : safeText(spell.damage_type, "");
  return {
    id: externalId || String(spell.id || spell._id || `spell-${normalizeLssSpellLookup(name)}`),
    catalog_id: String(spell.catalog_id || spell.id || spell._id || ""),
    ...(typeof spell.notes === "string" ? { notes: spell.notes } : {}),
    external_id: options.externalId ? String(options.externalId) : "",
    name,
    ru_name: name,
    en_name: safeText(spell.en_name || spell.enName, ""),
    level,
    school: safeText(spell.school || spell.school_ru, ""),
    casting_time: safeText(spell.casting_time || spell.castingTime || spell.time, ""),
    time: safeText(spell.casting_time || spell.castingTime || spell.time, ""),
    range: safeText(spell.range || spell.distance, ""),
    duration: safeText(spell.duration, ""),
    components: safeText(spell.components_display || spell.components?.display || spell.components, ""),
    description: safeText(spell.description || spell.summary || spell.text || spell.short_rules, ""),
    summary: safeText(spell.summary || spell.description, ""),
    damage_type: damageTypes,
    concentration: Boolean(spell.concentration),
    ritual: Boolean(spell.ritual),
    prepared: Boolean(options.prepared),
    source_kind: options.sourceKind || "lss_catalog_bridge",
    bridge_confidence: options.confidence || "catalog",
  };
}

function collectOriginalSpellIdArray(profile, key) {
  const roots = [
    profile?.spellsMeta,
    profile?.__lssRoot?.spells,
    profile?.spells,
    profile?.externalSpells,
  ];
  const out = [];
  roots.forEach((root) => {
    const values = root && Array.isArray(root[key]) ? root[key] : [];
    values.forEach((value) => {
      const id = String(value || "").trim();
      if (id && !out.includes(id)) out.push(id);
    });
  });
  return out;
}

function hydrateOriginalLssSpellExport(profile) {
  if (!profile || typeof profile !== "object") return profile;
  const meta = profile.spellsMeta && typeof profile.spellsMeta === "object" ? profile.spellsMeta : {};
  const prepared = collectOriginalSpellIdArray(profile, "prepared");
  if (!Array.isArray(meta.prepared) && !prepared.length) prepared.push(...getPreparedSpellIds(profile).map(String));
  const book = collectOriginalSpellIdArray(profile, "book");
  const externalIds = Array.from(new Set([...prepared, ...book].filter(isOriginalLssSpellObjectId)));
  const indexes = getLssSpellCatalogIndexes();
  const manual = readExternalLssSpellMap(profile);
  const preparedSet = new Set(prepared);
  const hints = getOriginalLssSpellNameHints(profile);
  const cards = [];
  const unresolvedIds = [];
  const existingLists = [
    profile.spellCards,
    profile.spellsCards,
    meta.cards,
    meta.preparedExpanded,
    meta.bookExpanded,
    profile.preparedSpellsExpanded,
    profile.bookSpellsExpanded,
    profile.spellsExpanded,
    profile.spellbook,
    profile.spellsList,
  ];
  const addCard = (card) => {
    if (!card || typeof card !== "object") return;
    const normalized = card.name || card.ru_name || card.title || card.en_name
      ? normalizeCatalogSpellForLss(card, {
          externalId: card.external_id || "",
          prepared: Boolean(card.prepared),
          confidence: card.bridge_confidence || "existing-card",
          sourceKind: card.source_kind || "existing-card",
        })
      : null;
    if (!normalized?.name) return;
    const catalogKey = String(normalized.catalog_id || card.catalog_id || "");
    const externalKey = String(normalized.external_id || card.external_id || "");
    const nameKey = normalizeLssSpellLookup(normalized.name);
    const foundIndex = cards.findIndex((item) => {
      if (catalogKey && String(item.catalog_id || "") === catalogKey) return true;
      if (externalKey && String(item.external_id || "") === externalKey) return true;
      return normalizeLssSpellLookup(item.name) === nameKey;
    });
    if (foundIndex >= 0) cards[foundIndex] = { ...cards[foundIndex], ...normalized, prepared: cards[foundIndex].prepared || normalized.prepared };
    else cards.push(normalized);
  };

  existingLists.forEach((list) => {
    if (Array.isArray(list)) list.forEach(addCard);
  });

  externalIds.forEach((externalId) => {
    let spell = indexes.byId.get(externalId);
    let confidence = spell ? "legacy-id" : "";
    const mapped = manual[externalId];
    if (!spell && mapped !== undefined) {
      if (mapped && typeof mapped === "object") {
        spell = mapped;
        confidence = "manual-card";
      } else {
        const target = String(mapped || "").trim();
        spell = indexes.byId.get(target) || indexes.byName.get(normalizeLssSpellLookup(target));
        confidence = spell ? "manual-map" : "";
      }
    }
    if (spell) addCard(normalizeCatalogSpellForLss(spell, { externalId, prepared: preparedSet.has(externalId), confidence }));
    else unresolvedIds.push(externalId);
  });

  // Text hints are useful even after the old ObjectIds were already lost by a
  // previous local save. This is the key fallback for existing installations.
  const canOrderMap = unresolvedIds.length > 0 && hints.length === unresolvedIds.length;
  hints.forEach((hint, index) => {
    const catalogSpell = findCatalogSpellByHint(indexes, hint);
    const linkedExternalId = canOrderMap ? unresolvedIds[index] : "";
    if (catalogSpell) {
      addCard(normalizeCatalogSpellForLss(catalogSpell, {
        externalId: linkedExternalId,
        prepared: linkedExternalId ? preparedSet.has(linkedExternalId) : true,
        level: hint.level ?? catalogSpell.level,
        sourceKind: "lss_text_catalog_hint",
        confidence: linkedExternalId ? "ordered-text-hint" : "exact-name-hint",
      }));
    } else {
      addCard({
        id: linkedExternalId || `lss-text-${hint.lookup.replace(/\s+/g, "-")}`,
        external_id: linkedExternalId,
        name: hint.name,
        ru_name: hint.name,
        level: Math.max(0, toNumber(hint.level, 0)),
        prepared: linkedExternalId ? preparedSet.has(linkedExternalId) : true,
        source_kind: "lss_text_hint",
        bridge_confidence: linkedExternalId ? "ordered-text-hint" : "text-only",
        description: `Название сохранено в ${hint.source}; механическая карточка пока не сопоставлена с нашим каталогом.`,
      });
    }
  });

  const linkedIds = new Set(cards.map((card) => String(card.external_id || "")).filter(Boolean));
  const stillUnresolved = unresolvedIds.filter((id) => !linkedIds.has(id));
  const resolvedPrepared = cards.filter(card => card.prepared ||
    [card.catalog_id, card.external_id, card.id].some(id => id && preparedSet.has(String(id))));
  const nextMeta = {
    ...meta,
    mode: meta.mode || profile?.__lssRoot?.spells?.mode || "cards",
    prepared,
    book,
    cards,
    preparedExpanded: resolvedPrepared,
    bookExpanded: cards,
    externalBridge: {
      source: indexes.source,
      external_count: externalIds.length,
      resolved_count: cards.length,
      hint_count: hints.length,
      unresolved_ids: stillUnresolved,
      catalog_count: indexes.entries.length,
      note: "ObjectId оригинального LSS не считается названием. Карточки берутся из нашего parsed-каталога или из читаемых подсказок листа.",
    },
  };
  profile.spellsMeta = nextMeta;
  profile.spellCards = cards;
  profile.spellsExpanded = cards;
  LSS_STATE.externalSpellBridge = {
    status: stillUnresolved.length ? (cards.length ? "partial" : "unresolved") : (cards.length ? "resolved" : "idle"),
    source: indexes.source,
    externalCount: externalIds.length,
    resolvedCount: cards.length,
    hintCount: hints.length,
    unresolvedIds: stillUnresolved,
  };
  return profile;
}

function validateLssFeatPayload(data) {
  return Boolean(data && typeof data === "object" && Array.isArray(data.entries));
}

function normalizeLssFeatEntry(entry = {}) {
  const mechanics = entry.mechanics || {};
  const featData = entry.feat_data || {};
  const abilityIncreases = Array.isArray(mechanics.ability_increases)
    ? mechanics.ability_increases
    : (Array.isArray(featData.ability_increases_round1) ? featData.ability_increases_round1 : []);
  const requirements = normalizeArray(mechanics.requirements?.length ? mechanics.requirements : featData.requirements);
  const shortRules = normalizeArray(mechanics.short_rules?.length ? mechanics.short_rules : entry.body).slice(0, 4);
  return {
    id: entry.id || featData.id || normalizeGuideLookup(entry.title || featData.ru_name || featData.en_name),
    label: entry.title || featData.ru_name || entry.name || "Черта",
    enName: featData.en_name || "",
    source: entry.source_url || entry.source || featData.source || "feats_bestiari_preview.json",
    sourceCode: featData.source_code || "",
    requirements,
    affects: normalizeArray(mechanics.affects?.length ? mechanics.affects : featData.affects_round1),
    abilityIncreases,
    shortRules,
    summary: entry.summary || shortRules[0] || "",
    raw: entry,
  };
}

function normalizeLssRulesFeatEntry(entry = {}) {
  const raw = entry || {};
  const shortRules = normalizeArray(raw.short_rules || raw.shortRules || raw.rules).slice(0, 5);
  return {
    id: raw.id || normalizeGuideLookup(raw.ru_name || raw.label || raw.name || raw.en_name),
    label: raw.ru_name || raw.label || raw.name || raw.title || raw.id || "Черта",
    enName: raw.en_name || raw.enName || "",
    source: raw.source_url || raw.source || "lss_constructor_rules.json",
    sourceCode: raw.source_code || raw.sourceCode || "",
    requirements: normalizeArray(raw.requirements),
    affects: normalizeArray(raw.affects),
    abilityIncreases: normalizeArray(raw.ability_increases || raw.abilityIncreases),
    shortRules,
    sourceGrants: normalizeArray(raw.source_grants || raw.sourceGrants),
    summary: raw.summary || shortRules[0] || "",
    raw,
  };
}

function getLssRulesFeatList() {
  const rules = getLssRules();
  const feats = rules?.feats;
  if (!feats || typeof feats !== "object") return [];
  const values = Array.isArray(feats) ? feats : Object.values(feats);
  return values.map(normalizeLssRulesFeatEntry).filter((feat) => feat.id && feat.label);
}

async function loadLssConstructorFeats() {
  if (LSS_FEATS_LOAD_PROMISE) return LSS_FEATS_LOAD_PROMISE;

  LSS_FEATS_LOAD_PROMISE = (async () => {
    LSS_STATE.constructorFeatsStatus = "loading";
    for (const url of LSS_FEATS_URLS) {
      try {
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) continue;
        const data = await response.json();
        if (!validateLssFeatPayload(data)) continue;
        LSS_STATE.constructorFeats = data.entries.map(normalizeLssFeatEntry).filter((feat) => feat.id && feat.label);
        LSS_STATE.constructorFeatsStatus = "loaded";
        LSS_STATE.constructorFeatsSource = url;
        return LSS_STATE.constructorFeats;
      } catch (_) {
        // Черты — дополнительный слой. Если файл не найден, конструктор остаётся рабочим.
      }
    }
    LSS_STATE.constructorFeats = [];
    LSS_STATE.constructorFeatsStatus = "fallback";
    LSS_STATE.constructorFeatsSource = "не загружено";
    return [];
  })();

  return LSS_FEATS_LOAD_PROMISE;
}

async function ensureLssFeatRulesLoaded() {
  return loadLssConstructorFeats();
}

function getLssFeatList() {
  const rulesFeats = getLssRulesFeatList();
  if (rulesFeats.length) return rulesFeats;
  return Array.isArray(LSS_STATE.constructorFeats) ? LSS_STATE.constructorFeats : [];
}

function getLssFeatByValue(value) {
  const raw = normalizeGuideLookup(value);
  if (!raw) return null;
  return getLssFeatList().find((feat) => {
    return [feat.id, feat.label, feat.enName].some((candidate) => normalizeGuideLookup(candidate) === raw);
  }) || null;
}

function getLssFeatsStatusLabel() {
  const rulesFeats = getLssRulesFeatList();
  if (rulesFeats.length) return `черты: ${rulesFeats.length}`;
  if (LSS_STATE.constructorFeatsStatus === "loaded") return `черты: ${getLssFeatList().length}`;
  if (LSS_STATE.constructorFeatsStatus === "loading") return "черты: загрузка";
  return "черты: fallback";
}

function getLssRules() {
  return validateLssConstructorRules(LSS_STATE.constructorRules) ? LSS_STATE.constructorRules : null;
}

function getLssRulesStatusLabel() {
  if (LSS_STATE.constructorRulesStatus === "loaded") {
    const rules = getLssRules();
    const report = rules?.build_report || {};
    const classes = toNumber(report.classes, Object.keys(rules?.classes || {}).length);
    const races = toNumber(report.races, Object.keys(rules?.races || {}).length);
    const backgrounds = toNumber(report.backgrounds, Object.keys(rules?.backgrounds || {}).length);
    return `rules JSON: ${classes} кл. / ${races} рас / ${backgrounds} пред. / ${getLssFeatsStatusLabel()}`;
  }
  if (LSS_STATE.constructorRulesStatus === "loading") return "rules: загрузка";
  return "rules: fallback";
}

function getLssRulesMap(section) {
  const rules = getLssRules();
  const map = rules?.[section];
  return map && typeof map === "object" ? map : null;
}

function getLssRulesLookup(section) {
  const rules = getLssRules();
  const map = rules?.lookup?.[section];
  return map && typeof map === "object" ? map : null;
}

function sortLssGuideList(list) {
  return [...(list || [])].sort((a, b) => String(a.label || a.ru_name || a.name || "").localeCompare(String(b.label || b.ru_name || b.name || ""), "ru"));
}

function sourceFromRulesItem(item, fallback = "lss_constructor_rules.json") {
  return item?.source_url || item?.source || fallback;
}

function parseHitDieFaces(value, fallback = 8) {
  const raw = String(value ?? "").toLowerCase();
  const match = raw.match(/d?\s*(4|6|8|10|12)/);
  return match ? Number(match[1]) : clampNumber(value, 4, 12, fallback);
}

function normalizeArray(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== null && item !== undefined && String(item).trim() !== "");
  if (typeof value === "string" && value.trim()) return value.split(/[,;]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function pickRulesObjectByValue(map, lookup, value, names = []) {
  const raw = normalizeGuideLookup(value);
  if (!raw || !map) return null;

  const lookupId = lookup?.[raw];
  if (lookupId && map[lookupId]) return map[lookupId];
  if (map[value]) return map[value];
  if (map[raw]) return map[raw];

  return Object.values(map).find((item) => {
    if (!item) return false;
    const candidates = [item.id, item.ru_name, item.en_name, item.name, item.label, ...names.map((name) => item?.[name])];
    return candidates.some((candidate) => normalizeGuideLookup(candidate) === raw);
  }) || null;
}

function rulesClassToGuide(item) {
  if (!item) return null;
  const prof = item.proficiencies || {};
  const spellcasting = item.spellcasting || {};
  const level1 = item.progression_by_level?.["1"]?.features || [];
  return {
    id: item.id || item.class_id || normalizeGuideLookup(item.ru_name || item.en_name || item.name),
    label: item.ru_name || item.name || item.en_name || item.id || "Класс",
    aliases: [item.id, item.en_name, item.ru_name].filter(Boolean),
    hitDie: item.hit_die_faces || parseHitDieFaces(item.hit_die, 8),
    saves: normalizeArray(item.saving_throws),
    primaryStats: normalizeArray(item.primary_abilities),
    armor: normalizeArray(prof.armor).join(", ") || "—",
    weapons: normalizeArray(prof.weapons).join(", ") || "—",
    tools: normalizeArray(prof.tools).join(", ") || "—",
    spellcasting: Boolean(spellcasting.has_spellcasting),
    spellAbility: spellcasting.ability || "",
    spellType: spellcasting.type || "заклинания",
    spellListId: spellcasting.spell_list_id || "",
    spellRefCount: toNumber(spellcasting.spell_ref_count, 0),
    role: item.role || prof.skills_text || "см. полное описание класса в Бестиарии",
    beginnerTip: item.beginner_tip || "LSS подтянул механику класса из rules JSON; полный текст класса открыт в Бестиарии.",
    level1,
    sourceGrants: normalizeArray(item.source_grants || item.grants || []),
    subclassChoiceLevel: toNumber(item.subclass_choice_level, null),
    subclasses: Array.isArray(item.subclasses) ? item.subclasses : [],
    progressionByLevel: item.progression_by_level || {},
    source: sourceFromRulesItem(item),
    sourceKind: "rules-json",
    raw: item,
  };
}

function rulesRaceToGuide(item) {
  if (!item) return null;
  const asi = item.ability_score_increase || {};
  const traits = normalizeArray(item.traits).map((trait) => typeof trait === "string" ? trait : trait?.name).filter(Boolean).slice(0, 8);
  const languages = item.languages && Object.keys(item.languages || {}).length
    ? Object.values(item.languages).join(", ")
    : "см. Бестиарий";
  return {
    id: item.id || normalizeGuideLookup(item.ru_name || item.en_name || item.name),
    label: item.ru_name || item.name || item.en_name || item.id || "Раса",
    aliases: [item.id, item.en_name, item.ru_name].filter(Boolean),
    size: normalizeSize(item.size?.value || item.size?.raw || item.size || "medium"),
    speed: toNumber(item.speed?.walk_ft, 30),
    abilityBonuses: normalizeAbilityBonusMap(asi.fixed || extractAbilityBonusesFromText(asi.raw || "")),
    abilityBonusesRaw: asi.raw || "",
    languages,
    traits,
    sourceGrants: normalizeArray(item.source_grants || item.grants || []),
    subraces: getRulesSubraceOptionsFromRaceItem(item, { source: sourceFromRulesItem(item) }),
    source: sourceFromRulesItem(item),
    sourceKind: "rules-json",
    raw: item,
  };
}

function rulesBackgroundToGuide(item) {
  if (!item) return null;
  const skills = normalizeArray(item.skill_proficiencies).map(normalizeSkillKeyFromAny).filter(Boolean);
  return {
    id: item.id || normalizeGuideLookup(item.ru_name || item.en_name || item.name),
    label: item.ru_name || item.name || item.en_name || item.id || "Предыстория",
    aliases: [item.id, item.en_name, item.ru_name].filter(Boolean),
    skills,
    tools: normalizeArray(item.tool_proficiencies).join(", ") || "—",
    languages: normalizeArray(item.languages).join(", ") || "—",
    feature: item.feature?.name || item.feature || "—",
    equipment: item.equipment_raw || "",
    sourceGrants: normalizeArray(item.source_grants || item.grants || []),
    source: sourceFromRulesItem(item),
    sourceKind: "rules-json",
    raw: item,
  };
}

function rulesSubclassToGuide(item, classGuide = null) {
  if (!item) return null;
  return {
    id: item.id || normalizeGuideLookup(item.name || item.ru_name || item.label),
    label: item.name || item.ru_name || item.label || item.id || "Подкласс",
    aliases: [item.id, item.name, item.ru_name].filter(Boolean),
    source: item.source_url || classGuide?.source || "lss_constructor_rules.json",
    sourceGroup: item.source_group || item.group || "подкласс",
    note: item.source_group || item.group || "",
    abilityBonuses: normalizeAbilityBonusMap(item.ability_bonuses || extractAbilityBonusesFromText(item.ability_score_increase?.raw || item.ability_score_increase || "")),
    abilityBonusesRaw: item.ability_score_increase?.raw || item.ability_score_increase || "",
    featuresByLevel: item.features_by_level || {},
    sourceGrants: normalizeArray(item.source_grants || item.grants || []),
    raw: item,
  };
}

function rulesSubraceToGuide(item, raceGuide = null) {
  if (!item) return null;
  const label = item.name || item.ru_name || item.label || item.title || item.en_name || item.id || "Подраса";
  const fullItem = item?.ability_score_increase ? item : (getRulesRawRaceItemByValue(label) || item);
  const asi = fullItem?.ability_score_increase || {};
  const traits = normalizeArray(fullItem?.traits).map((trait) => typeof trait === "string" ? trait : trait?.name).filter(Boolean).slice(0, 8);
  return {
    id: fullItem.id || item.id || normalizeGuideLookup(label),
    label: fullItem.ru_name || fullItem.name || label,
    aliases: [fullItem.id, item.id, item.name, item.ru_name, item.en_name, item.label, item.title, fullItem.ru_name, fullItem.en_name].filter(Boolean),
    source: fullItem.source_url || item.source_url || item.url || raceGuide?.source || "lss_constructor_rules.json",
    sourceGroup: item.group_title || item.source_group || item.group || "варианты расы",
    note: item.group_title || item.relationship_guess || item.note || (fullItem?.source ? String(fullItem.source) : "вариант из rules JSON"),
    abilityBonuses: normalizeAbilityBonusMap(asi.fixed || extractAbilityBonusesFromText(asi.raw || "")),
    abilityBonusesRaw: asi.raw || "",
    traits,
    sourceGrants: normalizeArray(fullItem.source_grants || item.source_grants || fullItem.grants || item.grants || []),
    reviewFlags: normalizeArray(fullItem.review_flags || item.review_flags || []),
    raw: fullItem || item,
  };
}

function getRulesSubraceOptionsFromRaceItem(item, raceGuide = null) {
  const direct = Array.isArray(item?.subrace_options) ? item.subrace_options : [];
  const linked = Array.isArray(item?.variant_refs) ? item.variant_refs : [];
  return [...direct, ...linked].map((entry) => rulesSubraceToGuide(entry, raceGuide)).filter(Boolean);
}

function normalizeSkillKeyFromAny(value) {
  const raw = normalizeGuideLookup(value);
  if (!raw) return "";
  if (raw === "расследование") return "investigation";
  if (raw === "внимательность") return "perception";
  if (raw === "обращение с животными") return "animal handling";
  if (SKILL_BASE_STATS[raw]) return raw;
  const found = Object.entries(SKILL_LABELS).find(([key, label]) => normalizeGuideLookup(label) === raw || normalizeGuideLookup(key) === raw);
  return found?.[0] || raw;
}


const DND_XP_THRESHOLDS = [0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000, 85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000];

function getXpProgressData(profile) {
  const info = profile?.info || {};
  const level = Math.max(1, toNumber(unwrapValue(info?.level, 1), 1));
  const xp = Math.max(0, toNumber(unwrapValue(info?.experience, 0), 0));
  const floor = DND_XP_THRESHOLDS[Math.min(level - 1, DND_XP_THRESHOLDS.length - 1)] ?? 0;
  const next = DND_XP_THRESHOLDS[Math.min(level, DND_XP_THRESHOLDS.length - 1)] ?? null;
  const percent = next && next > floor ? Math.max(0, Math.min(100, ((xp - floor) / (next - floor)) * 100)) : 100;
  return { level, xp, floor, next, percent };
}

function getSpellQuickSummary(profile) {
  const compiled = profile?.__lssCompiled;
  const code = compiled?.spellcasting?.ability || getSpellcastingAbilityCode(profile);
  const ability = STAT_LABELS[code] || code;
  const attack = compiled?.derived?.spell_attack ?? (getStatModifier(profile, code) + getProficiencyBonus(profile));
  const saveDc = compiled?.derived?.spell_save_dc ?? (8 + attack);
  const slots = getSpellSlots(profile);
  const totalSlots = slots.reduce((sum, slot) => sum + toNumber(slot.total, 0), 0);
  const freeSlots = slots.reduce((sum, slot) => sum + Math.max(0, toNumber(slot.total, 0) - toNumber(slot.filled, 0)), 0);
  return {
    ability,
    attack,
    saveDc,
    slots,
    totalSlots,
    freeSlots,
  };
}

function rollSelectedDie(type) {
  const match = String(type || '').match(/d(\d+)/i);
  const sides = match ? Number(match[1]) : 20;
  const result = Math.floor(Math.random() * sides) + 1;
  LSS_STATE.diceType = `d${sides}`;
  LSS_STATE.lastRoll = { type: `d${sides}`, result, at: Date.now() };
  return LSS_STATE.lastRoll;
}

function updateLssProfile(mutator, toastMessage = '') {
  if (!LSS_STATE.profile) return;
  const nextProfile = cloneData(LSS_STATE.profile || {});
  mutator(nextProfile);
  setLssData(nextProfile, { persistLocal: true, source: 'manual' });
  renderLSS();
  if (toastMessage) showToast(toastMessage);
}

function quickAdjustHp(delta) {
  const current = Math.max(0, toNumber(unwrapValue(LSS_STATE.profile?.vitality?.['hp-current'], 0), 0));
  const next = Math.max(0, current + delta);
  if (!confirm(`Изменить текущие хиты: ${current} → ${next}?`)) return;
  updateLssProfile((profile) => {
    profile.vitality = profile.vitality || {};
    profile.vitality['hp-current'] = preserveValueNode(profile.vitality['hp-current'], next);
  }, 'Хиты обновлены');
}

function quickSetHp() {
  const current = Math.max(0, toNumber(unwrapValue(LSS_STATE.profile?.vitality?.['hp-current'], 0), 0));
  const raw = prompt('Текущие хиты персонажа', String(current));
  if (raw === null) return;
  const next = Math.max(0, toNumber(raw, current));
  if (!confirm(`Сохранить текущие хиты: ${current} → ${next}?`)) return;
  updateLssProfile((profile) => {
    profile.vitality = profile.vitality || {};
    profile.vitality['hp-current'] = preserveValueNode(profile.vitality['hp-current'], next);
  }, 'Хиты обновлены');
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function cloneData(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function unwrapValue(node, fallback = "") {
  if (node === null || node === undefined) return fallback;

  if (
    typeof node === "string" ||
    typeof node === "number" ||
    typeof node === "boolean"
  ) {
    return node;
  }

  if (typeof node === "object") {
    if ("value" in node) return unwrapValue(node.value, fallback);
    if ("score" in node) return unwrapValue(node.score, fallback);
    if ("filled" in node && Object.keys(node).length === 1) {
      return unwrapValue(node.filled, fallback);
    }
  }

  return fallback;
}

function capitalizeRu(value) {
  const str = String(value || "");
  if (!str) return "";
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function getNested(obj, path, fallback = null) {
  try {
    const value = path.split(".").reduce((acc, key) => acc?.[key], obj);
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function setNested(obj, path, value) {
  const keys = path.split(".");
  let current = obj;

  keys.forEach((key, index) => {
    const isLast = index === keys.length - 1;

    if (isLast) {
      current[key] = value;
      return;
    }

    if (!current[key] || typeof current[key] !== "object") {
      current[key] = {};
    }

    current = current[key];
  });
}

function statMod(score) {
  return Math.floor((toNumber(score, 10) - 10) / 2);
}

function formatSigned(num) {
  const n = toNumber(num, 0);
  return n >= 0 ? `+${n}` : `${n}`;
}

function joinNonEmpty(values, separator = ", ") {
  return values
    .map((value) => String(value ?? "").trim())
    .filter(Boolean)
    .join(separator);
}

function normalizeSize(value) {
  const key = normalizeSizeKey(value || "medium");
  const option = LSS_SIZE_OPTIONS.find((item) => item.value === key);
  return option?.label || safe(value, "Средний");
}

const LSS_SIZE_OPTIONS = [
  { value: "tiny", label: "Крошечный" },
  { value: "small", label: "Маленький" },
  { value: "medium", label: "Средний" },
  { value: "large", label: "Большой" },
  { value: "huge", label: "Огромный" },
  { value: "gargantuan", label: "Гигантский" },
];

const LSS_ALIGNMENT_OPTIONS = [
  "Законно-добрый",
  "Нейтрально-добрый",
  "Хаотично-добрый",
  "Законно-нейтральный",
  "Истинно нейтральный",
  "Хаотично-нейтральный",
  "Законно-злой",
  "Нейтрально-злой",
  "Хаотично-злой",
  "Не выбрано",
];

function normalizeAlignment(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const lookup = raw.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9]+/g, " ").trim();
  const aliases = {
    "lawful good": "Законно-добрый",
    "законно добрый": "Законно-добрый",
    "neutral good": "Нейтрально-добрый",
    "нейтрально добрый": "Нейтрально-добрый",
    "chaotic good": "Хаотично-добрый",
    "хаотично добрый": "Хаотично-добрый",
    "lawful neutral": "Законно-нейтральный",
    "законно нейтральный": "Законно-нейтральный",
    "true neutral": "Истинно нейтральный",
    "neutral": "Истинно нейтральный",
    "истинно нейтральный": "Истинно нейтральный",
    "нейтральный": "Истинно нейтральный",
    "chaotic neutral": "Хаотично-нейтральный",
    "хаотично нейтральный": "Хаотично-нейтральный",
    "lawful evil": "Законно-злой",
    "законно злой": "Законно-злой",
    "neutral evil": "Нейтрально-злой",
    "нейтрально злой": "Нейтрально-злой",
    "chaotic evil": "Хаотично-злой",
    "хаотично злой": "Хаотично-злой",
    "не выбрано": "",
  };
  return aliases[lookup] ?? raw;
}

function getAlignmentOptionsHtml(value = "") {
  const normalized = normalizeAlignment(value);
  const options = ["", ...LSS_ALIGNMENT_OPTIONS];
  return options.map((label) => {
    const display = label || "Выбери мировоззрение";
    const selected = (label || "") === normalized ? "selected" : "";
    return `<option value="${escapeHtml(label)}" ${selected}>${escapeHtml(display)}</option>`;
  }).join("");
}

const LSS_ALIGNMENT_GRID = [
  [
    { value: "Законно-добрый", short: "ЗД", note: "Герой держит слово и защищает слабых. Он добьётся честного суда для несправедливо обвинённого." },
    { value: "Нейтрально-добрый", short: "НД", note: "Помощь людям важнее формальностей. Герой найдёт лекарство для больного, даже если тот не сможет заплатить." },
    { value: "Хаотично-добрый", short: "ХД", note: "Свобода и сострадание важнее приказов. Герой тайно выведет узников из темницы тирана." },
  ],
  [
    { value: "Законно-нейтральный", short: "ЗН", note: "Герой ставит долг выше личных симпатий. Он потребует ответа даже от друга, нарушившего клятву." },
    { value: "Истинно нейтральный", short: "ИН", note: "Герой судит по обстоятельствам. В споре двух домов он может остаться в стороне, пока не пострадают его близкие." },
    { value: "Хаотично-нейтральный", short: "ХН", note: "Герой сам выбирает свой путь. Он откажется от выгодного поручения, если взамен придётся присягнуть на верность." },
  ],
  [
    { value: "Законно-злой", short: "ЗЗ", note: "Герой использует порядок в своих интересах. Он воспользуется мелким пунктом договора, чтобы забрать чужую землю." },
    { value: "Нейтрально-злой", short: "НЗ", note: "Личная выгода важнее чужого благополучия. Герой продаст секрет союзника тому, кто больше заплатит." },
    { value: "Хаотично-злой", short: "ХЗ", note: "Герой не признаёт ограничений и не щадит других. За оскорбление он может сжечь целую таверну." },
  ],
];

function alignmentDescription(value) {
  const item = LSS_ALIGNMENT_GRID.flat().find(entry => entry.value === value);
  return `<h4>${escapeHtml(value || "Выберите мировоззрение")}</h4>
    <p>${escapeHtml(item?.note || (value ? "Ваш вариант сохранится, пока вы не выберете другой." : "Вверху — добро, внизу — зло. Слева — закон, справа — хаос. Центр означает нейтральность."))}</p>`;
}

function renderLssAlignmentGrid(fieldId, value = "") {
  const normalized = normalizeAlignment(value);
  const buttons = LSS_ALIGNMENT_GRID.flat().map(({value, short}, i) => {
    const x = i % 3 - 1, y = Math.floor(i / 3) - 1;
    const r = 39 / (Math.hypot(x,y) || 1);
    return `<button type="button" aria-label="${value}" title="${value}" aria-pressed="${normalized === value}"
      style="left:${50+x*r}%;top:${50+y*r}%" data-lss-alignment-target="${fieldId}" data-lss-alignment-value="${value}">${short}</button>`;
  }).join("");
  return `<input id="${fieldId}" type="hidden" value="${escapeHtml(normalized)}">
    <div class="lss-compass" data-lss-alignment-grid="${fieldId}">
      <div class="lss-dial" role="group" aria-label="Мировоззрение">
        <span>Добро</span><span>Закон</span><span>Хаос</span><span>Зло</span>${buttons}
      </div>
      <div class="lss-compass-info">
        <div aria-live="polite">${alignmentDescription(normalized)}</div>
        <button type="button" class="btn btn-secondary" data-lss-alignment-target="${fieldId}" data-lss-alignment-value="">Сбросить выбор</button>
      </div>
    </div>`;
}

function bindLssAlignmentPickers() {
  document.querySelectorAll("[data-lss-alignment-target]").forEach((button) => {
    if (button.dataset.alignmentBound === "1") return;
    button.dataset.alignmentBound = "1";
    button.addEventListener("click", () => {
      const targetId = button.dataset.lssAlignmentTarget || "";
      const input = getSection(targetId);
      if (!input) return;
      input.value = normalizeAlignment(button.dataset.lssAlignmentValue || "");
      const grid = button.closest("[data-lss-alignment-grid]");
      if (!grid) return;
      grid.querySelector("[aria-live]").innerHTML = alignmentDescription(input.value);
      grid.querySelectorAll("[data-lss-alignment-target]").forEach((node) => {
        const active = normalizeAlignment(node.dataset.lssAlignmentValue || "") === input.value && input.value;
        if (node.hasAttribute("aria-pressed")) node.setAttribute("aria-pressed", String(Boolean(active)));
      });
    });
  });
}

function normalizeSizeKey(value) {
  const raw = String(value || "").trim().toLowerCase();
  const aliases = {
    tiny: "tiny",
    "крошечный": "tiny",
    "крошечная": "tiny",
    small: "small",
    "маленький": "small",
    "маленькая": "small",
    medium: "medium",
    "средний": "medium",
    "средняя": "medium",
    large: "large",
    "большой": "large",
    "большая": "large",
    huge: "huge",
    "огромный": "huge",
    "огромная": "huge",
    gargantuan: "gargantuan",
    "гигантский": "gargantuan",
    "гигантская": "gargantuan",
  };
  return aliases[raw] || raw || "medium";
}

function getSizeOptionsHtml(value = "medium") {
  const selectedKey = normalizeSizeKey(value || "medium");
  return LSS_SIZE_OPTIONS.map((option) => `
    <option value="${escapeHtml(option.value)}" ${option.value === selectedKey ? "selected" : ""}>${escapeHtml(option.label)}</option>
  `).join("");
}

function getLocalStorageKey() {
  const user = window.__appUser;
  const userKey =
    user?.email ||
    user?.id ||
    (getToken() ? "auth-user" : "guest");

  return `lssData:${userKey}`;
}

function getLocalStorageKeys() {
  const keys = [getLocalStorageKey(), "lssData:last"];
  if (getToken()) keys.push("lssData:auth-user");
  else keys.push("lssData:guest");
  return [...new Set(keys)];
}

function saveLocalLssRaw(raw) {
  try {
    const serialized = JSON.stringify(raw);
    getLocalStorageKeys().forEach((key) => {
      localStorage.setItem(key, serialized);
    });
  } catch (_) {}
}

function loadLocalLssRaw() {
  try {
    for (const key of getLocalStorageKeys()) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = tryParseJson(raw);
      if (parsed) return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function clearLocalLssRaw() {
  try {
    getLocalStorageKeys().forEach((key) => localStorage.removeItem(key));
  } catch (_) {}
}

function getLssCharacterPool() {
  return Array.isArray(LSS_STATE.characterPool) ? LSS_STATE.characterPool : [];
}


function lssEditDomKey(key) {
  return String(key || "")
    .trim()
    .replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function getProfileName(profile) {
  return String(
    unwrapValue(profile?.name, "") ||
    unwrapValue(profile?.info?.name, "") ||
    "Персонаж"
  ).trim() || "Персонаж";
}

function getProfileCharacterId(profile = null) {
  const candidate =
    profile?.__dndTraderCharacterId ||
    profile?.character_id ||
    "";
  const id = Number(candidate);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function numericInputAttrs(min = null, max = null, step = 1) {
  const parts = ['type="number"', 'inputmode="numeric"', 'autocomplete="off"'];
  if (min !== null && min !== undefined) parts.push(`min="${escapeHtml(String(min))}"`);
  if (max !== null && max !== undefined) parts.push(`max="${escapeHtml(String(max))}"`);
  if (step !== null && step !== undefined) parts.push(`step="${escapeHtml(String(step))}"`);
  return parts.join(" ");
}

function preserveValueNode(previous, value, name = "") {
  if (previous && typeof previous === "object" && !Array.isArray(previous)) {
    return {
      ...previous,
      ...(name ? { name } : previous.name ? { name: previous.name } : {}),
      value,
    };
  }
  return name ? { name, value } : { value };
}

function setLssValue(profile, path, value, name = "") {
  setNested(profile, path, preserveValueNode(getNested(profile, path, null), value, name));
}

function getCoins(profile) {
  const coins = profile?.coins && typeof profile.coins === "object" ? profile.coins : {};
  return {
    pp: toNumber(unwrapValue(coins.pp, 0), 0),
    gp: toNumber(unwrapValue(coins.gp, 0), 0),
    ep: toNumber(unwrapValue(coins.ep, 0), 0),
    sp: toNumber(unwrapValue(coins.sp, 0), 0),
    cp: toNumber(unwrapValue(coins.cp, 0), 0),
  };
}

function extractProfileStatsForAccount(profile) {
  const result = {};
  STAT_DEFS.forEach(({ key }) => {
    result[key] = Math.max(1, Math.min(30, toNumber(getNested(profile, `stats.${key}.score`, 10), 10)));
  });
  return result;
}

function buildAccountCharacterPayload(profile, options = {}) {
  const normalized = normalizeLssProfileForSave(profile);
  const id = getProfileCharacterId(normalized);
  const payload = {
    name: getProfileName(normalized),
    class_name: String(unwrapValue(normalized?.info?.charClass, "") || "").trim(),
    level: Math.max(1, toNumber(unwrapValue(normalized?.info?.level, 1), 1)),
    race: String(unwrapValue(normalized?.info?.race, "") || "").trim(),
    alignment: String(unwrapValue(normalized?.info?.alignment, "") || "").trim(),
    experience: Math.max(0, toNumber(unwrapValue(normalized?.info?.experience, 0), 0)),
    stats: extractProfileStatsForAccount(normalized),
    data: {
      lss: normalized,
      lss_updated_at: new Date().toISOString(),
      lss_source: String(LSS_STATE.source || "manual"),
    },
    make_active: options.makeActive !== false,
  };
  if (id && !options.createNew) payload.id = id;
  return payload;
}

async function syncLssCharacterToAccount(profile, options = {}) {
  if (!getToken()) {
    return { profile, payload: null, account: null, skipped: true };
  }

  const payload = buildAccountCharacterPayload(profile, options);

  try {
    const accountPayload = await apiPost("/account/characters", payload);
    const character = accountPayload?.character || accountPayload?.showcase?.active_character || null;
    const characterId = Number(character?.id || accountPayload?.user?.active_character_id || payload.id || 0);
    const nextProfile = cloneData(profile || {});

    if (Number.isFinite(characterId) && characterId > 0) {
      nextProfile.__dndTraderCharacterId = characterId;
      nextProfile.character_id = characterId;
      LSS_STATE.selectedCharacterId = String(characterId);
    }

    if (Array.isArray(accountPayload?.characters)) {
      LSS_STATE.characterPool = accountPayload.characters;
    }

    if (accountPayload?.user && typeof accountPayload.user === "object") {
      window.__appUser = {
        ...(window.__appUser || {}),
        ...accountPayload.user,
      };
    }

    try {
      window.dispatchEvent(new CustomEvent("dnd:account:changed", { detail: accountPayload }));
      window.dispatchEvent(new CustomEvent("dnd:lss:character-synced", { detail: { character, account: accountPayload } }));
    } catch (_) {}

    return { profile: nextProfile, payload, account: accountPayload, skipped: false };
  } catch (error) {
    console.warn("LSS character sync unavailable:", error);
    return { profile, payload, account: null, skipped: false, error };
  }
}

function buildBlankProfileFromCharacter(character = {}) {
  const name = String(character?.name || "Персонаж").trim() || "Персонаж";
  const className = String(character?.class_name || "").trim();
  const level = Math.max(1, toNumber(character?.level, 1));
  const race = String(character?.race || "").trim();
  const alignment = String(character?.alignment || "").trim();
  const statsSource = character?.stats && typeof character.stats === "object" ? character.stats : {};
  const stats = {};

  STAT_DEFS.forEach(({ key }) => {
    const raw = statsSource[key];
    const score = Math.max(1, Math.min(30, toNumber(typeof raw === "object" ? raw?.score : raw, 10)));
    stats[key] = { name: key, score, modifier: statMod(score), check: statMod(score) };
  });

  const skills = {};
  Object.entries(SKILL_BASE_STATS).forEach(([skillKey, baseStat]) => {
    skills[skillKey] = { baseStat, name: skillKey, isProf: 0 };
  });

  return {
    __dndTraderCharacterId: Number(character?.id || 0) || undefined,
    character_id: Number(character?.id || 0) || undefined,
    name,
    info: {
      name: { name: "name", value: name },
      charClass: { name: "charClass", value: className },
      charSubclass: { name: "charSubclass", value: "" },
      subrace: { name: "subrace", value: "" },
      level: { name: "level", value: level },
      background: { name: "background", value: "" },
      playerName: { name: "playerName", value: "" },
      race: { name: "race", value: race },
      alignment: { name: "alignment", value: alignment },
      experience: { name: "experience", value: Math.max(0, toNumber(character?.experience, 0)) },
      size: { name: "size", value: "medium" },
      statsMethod: { name: "statsMethod", value: "manual" },
      multiclass: { name: "multiclass", value: "" },
      multiclassEnabled: { name: "multiclassEnabled", value: false },
    },
    subInfo: {
      age: { name: "age", value: "" },
      height: { name: "height", value: "" },
      weight: { name: "weight", value: "" },
      eyes: { name: "eyes", value: "" },
      skin: { name: "skin", value: "" },
      hair: { name: "hair", value: "" },
    },
    proficiency: 2,
    stats,
    saves: STAT_DEFS.reduce((acc, { key }) => ({ ...acc, [key]: { name: key, isProf: false } }), {}),
    skills,
    vitality: {
      "hp-current": { value: 10 },
      "hp-max": { value: 10 },
      "hp-temp": { value: 0 },
      speed: { value: 30 },
      initiative: { value: 0 },
      ac: { value: 10 },
      "hit-die": { value: "d8" },
      "hp-dice-current": { value: 1 },
    },
    spellsInfo: { base: { name: "base", value: "", code: "int" }, save: { name: "save", value: "" }, mod: { name: "mod", value: "" } },
    spells: {},
    coins: {
      pp: { value: 0 },
      gp: { value: 0 },
      ep: { value: 0 },
      sp: { value: 0 },
      cp: { value: 0 },
    },
    conditions: [],
    weaponsList: [],
    appearance: "",
    background: "",
    personality: "",
    ideals: "",
    bonds: "",
    flaws: "",
    equipment: "",
    allies: "",
    quests: "",
    attacks: "",
    prof: "",
    "notes-1": "",
    "notes-2": "",
  };
}


const DRACONIC_ANCESTRIES = {
  black: "Чёрный", blue: "Синий", brass: "Латунный", bronze: "Бронзовый", copper: "Медный",
  gold: "Золотой", green: "Зелёный", red: "Красный", silver: "Серебряный", white: "Белый",
};

function showDraconicAncestry(race, variant) {
  return ["dragonborn", "драконорожденный", "драконорождённый", "драконорождённая", "драконорожденная"]
    .includes(String(race || "").trim().toLowerCase()) &&
    !/ftd|chromatic|metallic|gem|цветн|металлическ|самоцвет|2024/i.test(variant || "");
}

function renderDraconicAncestryField(id, race = "", variant = "", selected = "") {
  return `<div class="filter-group" ${showDraconicAncestry(race, variant) ? "" : 'style="display:none"'}>
    <label for="${id}">Драконье наследие (2014)</label><select id="${id}">
      <option value="">Не выбрано</option>
      ${Object.entries(DRACONIC_ANCESTRIES).map(([key, label]) =>
        `<option value="${key}" ${key === selected ? "selected" : ""}>${label}</option>`).join("")}
    </select></div>`;
}

function buildStarterProfileFromForm(formData = {}) {
  const name = sanitizePlainText(formData.name || "", { max: 60, allowNumbers: false }) || "Новый персонаж";
  const charClass = sanitizePlainText(formData.charClass || "", { max: 40 });
  const race = sanitizePlainText(formData.race || "", { max: 40 });
  const background = sanitizePlainText(formData.background || "", { max: 50 });
  const subrace = sanitizePlainText(formData.subrace || "", { max: 60 });
  const level = clampNumber(formData.level, 1, 20, 1);

  const profile = buildBlankProfileFromCharacter({

    name,
    class_name: charClass,
    level,
    race,
    alignment: normalizeAlignment(sanitizePlainText(formData.alignment || "", { max: 50 })),
    experience: toNumber(formData.experience, 0),
  });

  profile.name = name;
  setLssValue(profile, "info.name", name, "name");
  setLssValue(profile, "info.charClass", charClass, "charClass");
  setLssValue(profile, "info.charSubclass", sanitizePlainText(formData.charSubclass || "", { max: 60 }), "charSubclass");
  setLssValue(profile, "info.subrace", subrace, "subrace");
  if (showDraconicAncestry(race, subrace) && Object.hasOwn(DRACONIC_ANCESTRIES, formData.draconicAncestry)) {
    setLssValue(profile, "info.draconicAncestry", formData.draconicAncestry, "draconicAncestry");
  }
  setLssValue(profile, "info.race", race, "race");
  setLssValue(profile, "info.background", background, "background");
  setLssValue(profile, "info.alignment", normalizeAlignment(sanitizePlainText(formData.alignment || "", { max: 50 })), "alignment");
  setLssValue(profile, "info.size", normalizeSize(formData.size || "medium"), "size");
  setLssValue(profile, "info.level", level, "level");
  setLssValue(profile, "info.experience", clampNumber(formData.experience, 0, null, 0), "experience");
  setLssValue(profile, "info.statsMethod", normalizeStatsMethod(formData.statsMethod || "manual"), "statsMethod");
  setLssValue(profile, "info.multiclass", sanitizePlainText(formData.multiclass || "", { max: 120 }), "multiclass");
  setLssValue(profile, "info.multiclassEnabled", Boolean(formData.multiclassEnabled), "multiclassEnabled");
  profile.proficiency = getProficiencyBonusByLevel(level);
  profile.proficiency_override = false;

  STAT_DEFS.forEach(({ key }) => {
    const score = clampNumber(formData[`stat_${key}`], 1, 30, 10);
    profile.stats[key] = { ...(profile.stats[key] || {}), name: key, score, modifier: statMod(score), check: statMod(score) };
  });

  applyClassGuideToProfile(profile, { source: "quick-create" });
  applySubclassGuideToProfile(profile, { source: "quick-create" });
  applyRaceGuideToProfile(profile, { source: "quick-create" });
  applySubraceGuideToProfile(profile, { source: "quick-create" });
  applyBackgroundGuideToProfile(profile, { source: "quick-create" });
  for (const [key, labels] of formData.skillSources || []) {
    const prev = profile.skills?.[key] || {};
    profile.skills ??= {};
    profile.skills[key] = {...prev,name:key,baseStat:SKILL_BASE_STATS[key],isProf:Math.max(prev.isProf||0,1),source:[...labels].join(" · ")};
  }

  profile.vitality = profile.vitality || {};
  profile.vitality["hp-current"] = preserveValueNode(profile.vitality["hp-current"], clampNumber(formData.hpCurrent, 0, 999, 10));
  profile.vitality["hp-max"] = preserveValueNode(profile.vitality["hp-max"], clampNumber(formData.hpMax, 1, 999, formData.hpCurrent || 10));
  profile.vitality["hp-temp"] = preserveValueNode(profile.vitality["hp-temp"], clampNumber(formData.hpTemp, 0, 999, 0));
  profile.vitality["hit-die"] = preserveValueNode(profile.vitality["hit-die"], normalizeHitDie(formData.hitDie, getHitDieValue(profile)), "hit-die");
  profile.vitality["hp-dice-current"] = preserveValueNode(profile.vitality["hp-dice-current"], clampNumber(formData.hitDiceCurrent, 0, 99, level), "hp-dice-current");
  profile.vitality["hp-mode"] = preserveValueNode(profile.vitality["hp-mode"], normalizeHpMode(formData.hpMode || "manual"), "hp-mode");
  profile.vitality.ac = preserveValueNode(profile.vitality.ac, clampNumber(formData.ac, 0, 40, 10));
  profile.vitality.initiative = preserveValueNode(profile.vitality.initiative, formData.initiative === "" || formData.initiative === undefined ? statMod(clampNumber(formData.stat_dex, 1, 30, 10)) : toNumber(formData.initiative, 0));
  profile.vitality.speed = preserveValueNode(profile.vitality.speed, clampNumber(formData.speed, 0, 300, 30));
  profile.ability_improvements = safeParseJsonArray(formData.abilityImprovements, []);
  if (formData.startingOrigin) profile.starting_origin=formData.startingOrigin;
  profile.feats = safeParseJsonArray(formData.feats, []);
  profile.applied_source_bonuses = safeParseJsonArray(formData.sourceAbilityBonuses, []);
  profile.applied_source_keys = Array.from(new Set(profile.applied_source_bonuses.flatMap((record) => normalizeArray(record?.source_keys || record?.source_key)).map(String).filter(Boolean)));
  if(formData.languages?.length) {
    profile.languages=formData.languages;
    profile.prof=(profile.prof||"")+"\nЯзыки · "+formData.languages.join(", ");
  }
  if(formData.loadout){
    if(!formData.manualGear) {
      profile.inventory=formData.loadout.inventory.map(normalizeLssInventoryEntry);
      profile.coins.gp.value=formData.loadout.gold;
    }
    for(const {spell,prepared,source} of formData.loadout.spells) appendCatalogSpell(profile,spell,prepared,source);
  }
  profile.__createdInDndTrader = true;

  applyProgressionSlots(profile,getExpectedSpellSlotsForProgression(getLssClassProgressionContract(profile)));
  return profile;
}

function normalizeLssProfileForSave(profile) {
  const next = cloneData(profile || {});
  const name = getProfileName(next);
  next.name = name;
  next.info = next.info || {};
  next.info.name = preserveValueNode(next.info.name, name, "name");
  next.info.level = preserveValueNode(next.info.level, Math.max(1, toNumber(unwrapValue(next.info.level, 1), 1)), "level");
  next.info.charClass = preserveValueNode(next.info.charClass, String(unwrapValue(next.info.charClass, "") || "").trim(), "charClass");
  next.info.charSubclass = preserveValueNode(next.info.charSubclass, String(unwrapValue(next.info.charSubclass, "") || "").trim(), "charSubclass");
  next.info.subrace = preserveValueNode(next.info.subrace, String(unwrapValue(next.info.subrace, "") || "").trim(), "subrace");
  next.info.race = preserveValueNode(next.info.race, String(unwrapValue(next.info.race, "") || "").trim(), "race");
  next.info.background = preserveValueNode(next.info.background, String(unwrapValue(next.info.background, "") || "").trim(), "background");
  next.info.alignment = preserveValueNode(next.info.alignment, normalizeAlignment(String(unwrapValue(next.info.alignment, "") || "").trim()), "alignment");
  next.info.size = preserveValueNode(next.info.size, normalizeSize(unwrapValue(next.info.size, "medium")), "size");
  next.info.experience = preserveValueNode(next.info.experience, Math.max(0, toNumber(unwrapValue(next.info.experience, 0), 0)), "experience");
  next.info.statsMethod = preserveValueNode(next.info.statsMethod, normalizeStatsMethod(unwrapValue(next.info.statsMethod, "manual")), "statsMethod");
  next.info.multiclass = preserveValueNode(next.info.multiclass, String(unwrapValue(next.info.multiclass, "") || "").trim(), "multiclass");
  next.info.multiclassEnabled = preserveValueNode(next.info.multiclassEnabled, Boolean(unwrapValue(next.info.multiclassEnabled, false)), "multiclassEnabled");
  const classContract = getLssClassProgressionContract(next);
  next.class_progression = classContract.rows.map((row, index) => ({
    id: row.id || `class-row-${index + 1}`,
    class_id: row.class_id,
    class_name: row.class_name,
    level: row.level,
    subclass_id: row.subclass_id || "",
    subclass_name: row.subclass_name || "",
    is_starting_class: index === 0,
    source: row.source || "lss_constructor",
  }));
  if (Boolean(unwrapValue(next.info.multiclassEnabled, false)) && next.class_progression.length) {
    const primary = next.class_progression[0];
    next.info.level = preserveValueNode(next.info.level, clampNumber(classContract.total_level, 1, 20, 1), "level");
    next.info.charClass = preserveValueNode(next.info.charClass, primary.class_name, "charClass");
    next.info.charSubclass = preserveValueNode(next.info.charSubclass, primary.subclass_name || "", "charSubclass");
    next.info.multiclass = preserveValueNode(next.info.multiclass, classContract.legacy_text, "multiclass");
  }
  next.ability_improvements = Array.isArray(next.ability_improvements) ? next.ability_improvements : [];
  next.feats = Array.isArray(next.feats) ? next.feats : [];
  next.applied_source_bonuses = Array.isArray(next.applied_source_bonuses) ? next.applied_source_bonuses : [];
  next.applied_source_keys = Array.isArray(next.applied_source_keys) ? Array.from(new Set(next.applied_source_keys.map(String))) : [];
  next.inventory = Array.isArray(next.inventory) ? next.inventory.map((item, index) => normalizeLssInventoryEntry(item, index)).filter(Boolean) : [];
  next.item_ac_authoritative = Boolean(next.item_ac_authoritative);
  next.vitality = next.vitality || {};
  next.stats = next.stats || {};
  next.saves = next.saves || {};
  next.skills = next.skills || {};
  next.coins = next.coins || {};
  next.vitality["hit-die"] = preserveValueNode(next.vitality["hit-die"], normalizeHitDie(next.vitality["hit-die"], getHitDieValue(next)), "hit-die");
  next.vitality["hp-dice-current"] = preserveValueNode(next.vitality["hp-dice-current"], Math.max(0, toNumber(unwrapValue(next.vitality["hp-dice-current"], 0), 0)), "hp-dice-current");
  next.vitality["hp-mode"] = preserveValueNode(next.vitality["hp-mode"], normalizeHpMode(unwrapValue(next.vitality["hp-mode"], "manual")), "hp-mode");

  STAT_DEFS.forEach(({ key }) => {
    const prev = next.stats[key] && typeof next.stats[key] === "object" ? next.stats[key] : {};
    const score = Math.max(1, Math.min(30, toNumber(prev.score ?? prev.value ?? next.stats[key], 10)));
    next.stats[key] = { ...prev, name: prev.name || key, score, modifier: statMod(score), check: statMod(score) };
    next.saves[key] = { ...(next.saves[key] || {}), name: key, isProf: Boolean(next.saves[key]?.isProf) };
  });

  Object.entries(SKILL_BASE_STATS).forEach(([skillKey, baseStat]) => {
    const prev = next.skills[skillKey] && typeof next.skills[skillKey] === "object" ? next.skills[skillKey] : {};
    next.skills[skillKey] = { ...prev, baseStat: prev.baseStat || baseStat, name: prev.name || skillKey, isProf: Math.min(2, Math.max(0, toNumber(prev.isProf?.value ?? prev.isProf, 0))) };
  });

  next.updatedAt = new Date().toISOString();
  return next;
}

function broadcastLssProfile(profile) {
  try {
    window.__LSS_EXPORT__ = cloneData(profile);
    window.__PLAYER_LSS__ = cloneData(profile);
    window.__sharedState = window.__sharedState || {};
    window.__sharedState.lss = {
      ...(window.__sharedState.lss || {}),
      raw: cloneData(profile),
      profile: cloneData(profile),
      updatedAt: Date.now(),
    };
    window.dispatchEvent(new CustomEvent("dnd:lss:updated", { detail: { profile: cloneData(profile) } }));
  } catch (_) {}
}

async function loadLssCharacterPool() {
  if (!getToken()) {
    LSS_STATE.characterPool = [];
    LSS_STATE.selectedCharacterId = "";
    return [];
  }

  try {
    const payload = await fetchAccount();
    LSS_STATE.characterPool = Array.isArray(payload?.characters) ? payload.characters : [];
    LSS_STATE.selectedCharacterId = String(
      payload?.user?.active_character_id ||
      LSS_STATE.selectedCharacterId ||
      LSS_STATE.characterPool[0]?.id ||
      ""
    ).trim();
  } catch (_) {
    LSS_STATE.characterPool = [];
  }

  return getLssCharacterPool();
}

// ------------------------------------------------------------
// 📝 RICH TEXT / TIPTAP
// ------------------------------------------------------------
function extractTipTapDoc(value) {
  if (!value) return null;

  if (value?.type === "doc" && Array.isArray(value.content)) {
    return value;
  }

  if (value?.data?.type === "doc" && Array.isArray(value.data.content)) {
    return value.data;
  }

  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed) return extractTipTapDoc(parsed);
  }

  return null;
}

function tiptapInline(nodes = []) {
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
            const url = String(mark?.attrs?.href || "");
            if (!/^https?:\/\//i.test(url)) return;
            const href = escapeHtml(url);
            text = `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;
          }
        });

        return text;
      }

      if (node.type === "hardBreak") return "<br />";

      return tiptapNode(node);
    })
    .join("");
}

function tiptapNode(node) {
  if (!node || typeof node !== "object") return "";

  if (node.type === "paragraph") {
    const content = tiptapInline(node.content || []);
    return `<p>${content || "&nbsp;"}</p>`;
  }

  if (node.type === "bulletList") {
    return `<ul>${(node.content || []).map(tiptapNode).join("")}</ul>`;
  }

  if (node.type === "orderedList") {
    const start = node.attrs?.start
      ? ` start="${Number(node.attrs.start)}"`
      : "";
    return `<ol${start}>${(node.content || []).map(tiptapNode).join("")}</ol>`;
  }

  if (node.type === "listItem") {
    return `<li>${(node.content || []).map(tiptapNode).join("")}</li>`;
  }

  if (node.type === "heading") {
    const level = Math.min(Math.max(Number(node.attrs?.level || 3), 1), 6);
    return `<h${level}>${tiptapInline(node.content || [])}</h${level}>`;
  }

  if (node.type === "blockquote") {
    return `<blockquote>${(node.content || []).map(tiptapNode).join("")}</blockquote>`;
  }

  if (node.type === "text") {
    return tiptapInline([node]);
  }

  return (node.content || []).map(tiptapNode).join("");
}

// Original LSS stores TipTap documents under text[key].value.data.
// Keep unchanged documents intact and prefer explicit edits, including clears.
function sheetEntry(profile, key) {
  const local = profile?.[key];
  const imported = profile?.text?.[key];
  const value = typeof local === "string" && local ? local : imported ?? local;
  return extractTipTapDoc(value?.value) || value?.value || value || "";
}

function entryPlainText(value) {
  const doc = extractTipTapDoc(value);
  return doc ? getRichTextPlainLines(doc).join("\n") : typeof value === "string" ? value : "";
}

function journalKeys(profile) {
  return [...new Set(["notes-1", "notes-2", ...Object.keys(profile || {}), ...Object.keys(profile?.text || {})])]
    .filter(key => /^notes-\d+$/.test(key))
    .sort((a,b) => Number(a.slice(6)) - Number(b.slice(6)));
}

function entryEditor(profile, key, title, id = key) {
  return `<div class="filter-group"><label for="lssEdit_${id}">${escapeHtml(title)}</label>
    <textarea id="lssEdit_${id}" data-sheet-entry="${key}" rows="4">${escapeHtml(entryPlainText(sheetEntry(profile, key)))}</textarea></div>`;
}

function renderPersonalEntry(profile, key, title) {
  const value = sheetEntry(profile, key);
  if (!entryPlainText(value).trim()) return "";
  return `<section class="cabinet-block lss-personal-entry"><h4>${escapeHtml(title)}</h4>${renderSheetText(value, "")}</section>`;
}

function renderRichText(value, fallback = "—") {
  const doc = extractTipTapDoc(value);
  if (!doc) {
    const plain = safe(
      typeof value === "string" ? value : unwrapValue(value, fallback),
      fallback
    );
    return `<p>${escapeHtml(String(plain))}</p>`;
  }

  return (doc.content || []).map(tiptapNode).join("") || `<p>${escapeHtml(fallback)}</p>`;
}

// ------------------------------------------------------------
// 🖼 IMAGE / META
// ------------------------------------------------------------
function unwrapImageCandidate(value) {
  if (!value) return "";

  if (typeof value === "string") {
    return value.trim();
  }

  if (typeof value === "object") {
    const nestedCandidates = [
      value.url,
      value.src,
      value.href,
      value.path,
      value.value,
      value.image,
      value.imageUrl,
      value.avatar,
      value.avatarUrl,
      value.portrait,
      value.photo,
      value.file,
      value.data,
    ];

    for (const candidate of nestedCandidates) {
      const resolved = unwrapImageCandidate(candidate);
      if (resolved) return resolved;
    }
  }

  return "";
}

function normalizeImageUrl(url) {
  const raw = unwrapImageCandidate(url);
  if (!raw) return "";

  if (
    raw.startsWith("http://") ||
    raw.startsWith("https://") ||
    raw.startsWith("data:image/") ||
    raw.startsWith("blob:") ||
    raw.startsWith("file:")
  ) {
    return raw;
  }

  if (raw.startsWith("/")) return raw;
  if (raw.startsWith("./")) return raw.slice(1);
  if (raw.startsWith("../")) return raw;
  if (raw.startsWith("static/")) return `/${raw}`;

  return `/static/images/${raw.replace(/^\/+/, "")}`;
}

function getPortraitUrl(profile) {
  const root = profile?.__lssRoot || LSS_STATE.raw || {};
  const rootParsedData =
    typeof root?.data === "string" ? tryParseJson(root.data) : root?.data;

  const candidates = [
    profile?.portrait,
    profile?.portraitUrl,
    profile?.image,
    profile?.imageUrl,
    profile?.avatar,
    profile?.avatarUrl,
    profile?.photo,
    profile?.photoUrl,
    profile?.picture,
    profile?.pictureUrl,
    profile?.pictures?.portrait,
    profile?.pictures?.image,
    profile?.media?.portrait,
    profile?.media?.image,
    profile?.art?.portrait,
    profile?.art?.image,
    profile?.assets?.portrait,
    profile?.assets?.avatar,
    profile?.visual?.portrait,
    profile?.visual?.avatar,
    profile?.info?.portrait,
    profile?.info?.image,
    profile?.cover,
    profile?.coverUrl,
    profile?.exportMeta?.portrait,

    root?.portrait,
    root?.portraitUrl,
    root?.image,
    root?.imageUrl,
    root?.avatar,
    root?.avatarUrl,
    root?.photo,
    root?.photoUrl,
    root?.picture,
    root?.pictureUrl,
    root?.media?.portrait,
    root?.media?.image,

    rootParsedData?.portrait,
    rootParsedData?.portraitUrl,
    rootParsedData?.image,
    rootParsedData?.imageUrl,
    rootParsedData?.avatar,
    rootParsedData?.avatarUrl,
    rootParsedData?.photo,
    rootParsedData?.photoUrl,
    rootParsedData?.picture,
    rootParsedData?.pictureUrl,
    rootParsedData?.media?.portrait,
    rootParsedData?.media?.image,
  ];

  const found = candidates
    .map((candidate) => normalizeImageUrl(candidate))
    .find(Boolean);

  return found || "";
}

function getEdition(profile) {
  return (
    safe(profile?.exportMeta?.edition, "") ||
    safe(profile?.edition, "") ||
    safe(LSS_STATE.raw?.edition, "")
  );
}

function getTagList(profile) {
  const rawTags =
    profile?.exportMeta?.tags ||
    profile?.tags ||
    LSS_STATE.raw?.tags ||
    [];
  return Array.isArray(rawTags) ? rawTags.filter(Boolean) : [];
}

function applyPortraitToProfile(profile, portraitValue) {
  if (!profile || typeof profile !== "object") return profile;
  const next = cloneData(profile);
  next.portrait = portraitValue || "";
  return next;
}

async function readFileAsDataUrl(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Не удалось прочитать изображение"));
    reader.readAsDataURL(file);
  });
}

// ------------------------------------------------------------
// 📊 STATS / SKILLS / SAVES
// ------------------------------------------------------------
function getSheetProficiencyBonus(profile) {
  return toNumber(profile?.proficiency, 2);
}

function getProficiencyBonus(profile) {
  // В 5e бонус мастерства определяется СУММАРНЫМ уровнем персонажа.
  // Для мультикласса берём сумму структурированных уровней, а не уровень
  // первого класса и не устаревшее поле из внешнего LSS-экспорта.
  if (profile?.proficiency_override === true) return getSheetProficiencyBonus(profile);
  const level = getLssStructuredTotalLevel(profile);
  return getProficiencyBonusByLevel(level);
}

function getStatScore(profile, key) {
  return toNumber(getNested(profile, `stats.${key}.score`, 10), 10);
}

function getStatModifier(profile, key) {
  const score = getStatScore(profile, key);
  const derived = statMod(score);
  const direct = getNested(profile, `stats.${key}.modifier`, null);

  if (direct !== null && direct !== undefined && direct !== "") {
    const directNum = toNumber(direct, derived);
    if (Math.abs(directNum - derived) <= 1) {
      return directNum;
    }
  }

  return derived;
}

function getDexInitiative(profile) {
  return getStatModifier(profile, "dex");
}

function getInitiativeModifier(profile) {
  const raw = unwrapValue(profile?.vitality?.initiative, "");
  if (raw === "" || raw === null || raw === undefined) return getDexInitiative(profile);
  return toNumber(raw, getDexInitiative(profile));
}

function hasSaveProficiency(profile, key) {
  return Boolean(getNested(profile, `saves.${key}.isProf`, false));
}

function getSaveModifier(profile, key) {
  const base = getStatModifier(profile, key);
  return hasSaveProficiency(profile, key)
    ? base + getProficiencyBonus(profile)
    : base;
}

function getSkillModifier(profile, skillKey) {
  const skill = getNested(profile, `skills.${skillKey}`, {});
  const baseStat = skill?.baseStat || SKILL_BASE_STATS[skillKey] || "int";
  const prof = toNumber(skill?.isProf, 0);
  const baseMod = getStatModifier(profile, baseStat);
  const proficiency = getProficiencyBonus(profile);

  return baseMod + prof * proficiency;
}

function isSkillProficient(profile, skillKey) {
  return toNumber(getNested(profile, `skills.${skillKey}.isProf`, 0), 0) > 0;
}

function getPassivePerception(profile) {
  return 10 + getSkillModifier(profile, "perception");
}

function getPassiveInsight(profile) {
  return 10 + getSkillModifier(profile, "insight");
}

function getPassiveInvestigation(profile) {
  return 10 + getSkillModifier(profile, "investigation");
}

const STAT_DEFS = [
  { key: "str", label: "Сила" },
  { key: "dex", label: "Ловкость" },
  { key: "con", label: "Телосложение" },
  { key: "int", label: "Интеллект" },
  { key: "wis", label: "Мудрость" },
  { key: "cha", label: "Харизма" },
];

const STAT_LABELS = Object.fromEntries(STAT_DEFS.map(({ key, label }) => [key, label]));
const STAT_SHORT_LABELS = {
  str: "СИЛ",
  dex: "ЛОВ",
  con: "ТЕЛ",
  int: "ИНТ",
  wis: "МДР",
  cha: "ХАР",
};

function getStatShortLabel(key) {
  return STAT_SHORT_LABELS[key] || String(key || "").toUpperCase();
}

function formatStatBonusMap(bonuses = {}) {
  const entries = Object.entries(bonuses || {})
    .filter(([, value]) => Number(value) !== 0)
    .map(([key, value]) => `${STAT_LABELS[key] || key} ${Number(value) > 0 ? "+" : ""}${value}`);
  return entries.length ? entries.join(", ") : "без бонусов к характеристикам";
}


function normalizeAbilityBonusMap(bonuses = {}) {
  const result = {};
  Object.entries(bonuses || {}).forEach(([key, value]) => {
    const statKey = normalizeStatKeyFromText(key);
    const number = Number(value);
    if (!statKey || !Number.isFinite(number) || number === 0) return;
    result[statKey] = (result[statKey] || 0) + number;
  });
  return result;
}

function normalizeStatKeyFromText(value) {
  const raw = normalizeGuideLookup(value);
  if (!raw) return "";
  const map = {
    str: ["str", "strength", "сила", "силы", "сил", "силе"],
    dex: ["dex", "dexterity", "ловкость", "ловкости", "лов", "ловке"],
    con: ["con", "constitution", "телосложение", "телосложения", "тел", "выносливость"],
    int: ["int", "intelligence", "интеллект", "интеллекта", "инт"],
    wis: ["wis", "wisdom", "мудрость", "мудрости", "мдр"],
    cha: ["cha", "charisma", "харизма", "харизмы", "хар"],
  };
  return Object.entries(map).find(([, aliases]) => aliases.some((alias) => normalizeGuideLookup(alias) === raw))?.[0] || "";
}

function extractAbilityBonusesFromText(text = "") {
  const raw = String(text || "");
  if (!raw.trim()) return {};
  const result = {};
  const statAliases = [
    ["str", "Сил(?:а|ы|е)?"],
    ["dex", "Ловкост(?:ь|и|ью)?"],
    ["con", "Телосложени(?:е|я|ю|ем)?"],
    ["int", "Интеллект(?:а|у|ом)?"],
    ["wis", "Мудрост(?:ь|и|ью)?"],
    ["cha", "Харизм(?:а|ы|е|ой)?"],
  ];
  statAliases.forEach(([key, pattern]) => {
    const regex = new RegExp(String.raw`${pattern}[^.]{0,80}?(?:увеличива(?:ет|ется|ются)|повыша(?:ет|ется|ются)|\+)[^0-9+\-]{0,24}([+\-]?\d+)`, "ig");
    let match;
    while ((match = regex.exec(raw))) {
      const number = Number(match[1]);
      if (Number.isFinite(number) && number !== 0) result[key] = Math.max(result[key] || 0, number);
    }
  });
  const allStatsMatch = raw.match(/всех характеристик[^0-9]{0,40}([+\-]?\d+)/i) || raw.match(/кажд(?:ая|ой|ую) характеристик(?:а|и)?[^0-9]{0,40}([+\-]?\d+)/i);
  if (allStatsMatch) {
    const number = Number(allStatsMatch[1]);
    if (Number.isFinite(number) && number !== 0) STAT_DEFS.forEach(({ key }) => { result[key] = number; });
  }
  return normalizeAbilityBonusMap(result);
}

function mergeAbilityBonusMaps(...maps) {
  const result = {};
  maps.forEach((map) => {
    Object.entries(normalizeAbilityBonusMap(map || {})).forEach(([key, value]) => {
      result[key] = (result[key] || 0) + Number(value || 0);
    });
  });
  return result;
}

function hasAbilityBonuses(map = {}) {
  return Object.values(map || {}).some((value) => Number(value) !== 0);
}

function getGuideSourceAbilityBonuses(guide) {
  const result = {};
  getGuideSourceGrants(guide).forEach((grant) => {
    if (!grant || grant.type !== "ability_bonus") return;
    const statKey = normalizeStatKeyFromText(grant.ability || grant.stat || grant.name || "");
    const value = Number(grant.value);
    if (!statKey || !Number.isFinite(value) || value === 0) return;
    // Парсер иногда сохраняет одну и ту же расовую прибавку из нескольких редакций.
    // Для одного источника берём максимальное значение, а не складываем дубликаты.
    result[statKey] = Math.max(Number(result[statKey] || 0), value);
  });
  return normalizeAbilityBonusMap(result);
}

function getGuideAbilityBonuses(guide) {

  if (!guide) return {};
  // Явное структурированное поле приоритетнее source_grants: в grants могут быть
  // повторения одной и той же механики из нескольких секций/редакций страницы.
  const direct = normalizeAbilityBonusMap(guide.abilityBonuses || {});
  if (hasAbilityBonuses(direct)) return direct;
  const grants = getGuideSourceAbilityBonuses(guide);
  if (hasAbilityBonuses(grants)) return grants;
  return extractAbilityBonusesFromText(guide.abilityBonusesRaw || "");
}

function mergeLineageAbilityBonusMaps(raceBonuses = {}, subraceBonuses = {}) {
  const result = normalizeAbilityBonusMap(raceBonuses || {});
  Object.entries(normalizeAbilityBonusMap(subraceBonuses || {})).forEach(([key, value]) => {
    // В корректных 5e-данных подраса обычно добавляет другую характеристику.
    // Пересечение чаще означает, что парсер принёс полный пакет варианта вместе
    // с базовой расой. Поэтому на пересечении берём максимум, а не складываем.
    result[key] = result[key] === undefined ? Number(value) : Math.max(Number(result[key]), Number(value));
  });
  return result;
}

const LSS_RACE_GUIDES = [
  { id: "human", label: "Человек", aliases: ["human", "человек", "люди"], size: "Средний", speed: 30, abilityBonuses: { str: 1, dex: 1, con: 1, int: 1, wis: 1, cha: 1 }, languages: "Общий + ещё 1 язык", traits: ["Универсальность"] },
  { id: "elf", label: "Эльф", aliases: ["elf", "эльф", "эльфийка"], size: "Средний", speed: 30, abilityBonuses: { dex: 2 }, languages: "Общий, эльфийский", traits: ["Тёмное зрение", "Наследие фей", "Транс"] },
  { id: "dwarf", label: "Дварф", aliases: ["dwarf", "дварф", "дворф", "гном дворф"], size: "Средний", speed: 25, abilityBonuses: { con: 2 }, languages: "Общий, дварфийский", traits: ["Тёмное зрение", "Дварфийская стойкость", "Знание камня"] },
  { id: "halfling", label: "Полурослик", aliases: ["halfling", "полурослик", "халфлинг"], size: "Маленький", speed: 25, abilityBonuses: { dex: 2 }, languages: "Общий, полуросличий", traits: ["Удачливый", "Храбрый", "Проворство полурослика"] },
  { id: "gnome", label: "Гном", aliases: ["gnome", "гном"], size: "Маленький", speed: 25, abilityBonuses: { int: 2 }, languages: "Общий, гномий", traits: ["Тёмное зрение", "Гномья хитрость"] },
  { id: "half-elf", label: "Полуэльф", aliases: ["half elf", "half-elf", "полуэльф", "полуэльфийка"], size: "Средний", speed: 30, abilityBonuses: { cha: 2 }, languages: "Общий, эльфийский + ещё 1", traits: ["Тёмное зрение", "Наследие фей", "Универсальные навыки"] },
  { id: "half-orc", label: "Полуорк", aliases: ["half orc", "half-orc", "полуорк", "полуорчиха"], size: "Средний", speed: 30, abilityBonuses: { str: 2, con: 1 }, languages: "Общий, орочий", traits: ["Тёмное зрение", "Непоколебимая стойкость", "Свирепые атаки"] },
  { id: "tiefling", label: "Тифлинг", aliases: ["tiefling", "тифлинг", "тифлингша"], size: "Средний", speed: 30, abilityBonuses: { cha: 2, int: 1 }, languages: "Общий, инфернальный", traits: ["Тёмное зрение", "Адское сопротивление", "Наследие"] },
  { id: "dragonborn", label: "Драконорождённый", aliases: ["dragonborn", "драконорожденный", "драконорождённый"], size: "Средний", speed: 30, abilityBonuses: { str: 2, cha: 1 }, languages: "Общий, драконий", traits: ["Дыхание дракона", "Сопротивление стихии"] },
];

const LSS_BACKGROUND_GUIDES = [
  { id: "acolyte", label: "Прислужник", aliases: ["acolyte", "прислужник", "служитель"], skills: ["insight", "religion"], tools: "—", languages: "+2 языка", feature: "Приют верующих" },
  { id: "charlatan", label: "Шарлатан", aliases: ["charlatan", "шарлатан"], skills: ["deception", "sleight of hand"], tools: "Набор для подделки, набор для грима", languages: "—", feature: "Фальшивая личность" },
  { id: "criminal", label: "Преступник", aliases: ["criminal", "преступник", "криминал"], skills: ["deception", "stealth"], tools: "Игровой набор, воровские инструменты", languages: "—", feature: "Криминальный контакт" },
  { id: "folk-hero", label: "Народный герой", aliases: ["folk hero", "народный герой", "герой народа"], skills: ["animal handling", "survival"], tools: "Ремесленный инструмент, транспорт", languages: "—", feature: "Гостеприимство простолюдинов" },
  { id: "guild-artisan", label: "Гильдейский ремесленник", aliases: ["guild artisan", "гильдейский ремесленник", "ремесленник"], skills: ["insight", "persuasion"], tools: "Ремесленный инструмент", languages: "+1 язык", feature: "Членство в гильдии" },
  { id: "noble", label: "Дворянин", aliases: ["noble", "дворянин", "дворянка"], skills: ["history", "persuasion"], tools: "Игровой набор", languages: "+1 язык", feature: "Положение привилегии" },
  { id: "outlander", label: "Чужеземец", aliases: ["outlander", "чужеземец", "скиталец"], skills: ["athletics", "survival"], tools: "Музыкальный инструмент", languages: "+1 язык", feature: "Странник" },
  { id: "sage", label: "Мудрец", aliases: ["sage", "мудрец", "учёный", "ученый"], skills: ["arcana", "history"], tools: "—", languages: "+2 языка", feature: "Исследователь" },
  { id: "sailor", label: "Моряк", aliases: ["sailor", "моряк", "морячка"], skills: ["athletics", "perception"], tools: "Навигаторские инструменты, транспорт водный", languages: "—", feature: "Проход на корабле" },
  { id: "soldier", label: "Солдат", aliases: ["soldier", "солдат", "военный"], skills: ["athletics", "intimidation"], tools: "Игровой набор, транспорт", languages: "—", feature: "Воинское звание" },
  { id: "urchin", label: "Беспризорник", aliases: ["urchin", "беспризорник", "уличный"], skills: ["sleight of hand", "stealth"], tools: "Воровские инструменты, набор для грима", languages: "—", feature: "Городские тайны" },
];

function getGuideFromCollection(collection, value) {
  const raw = normalizeGuideLookup(value);
  if (!raw) return null;
  return collection.find((guide) => {
    if (normalizeGuideLookup(guide.label) === raw || normalizeGuideLookup(guide.id) === raw) return true;
    return (guide.aliases || []).some((alias) => normalizeGuideLookup(alias) === raw);
  }) || null;
}

function getRulesRawRaceItemByValue(value) {
  const map = getLssRulesMap("races");
  const lookup = getLssRulesLookup("race_by_name");
  return pickRulesObjectByValue(map, lookup, value);
}

function getRulesRaceGuide(value) {
  const item = getRulesRawRaceItemByValue(value);
  return rulesRaceToGuide(item);
}

function getRulesBackgroundGuide(value) {
  const map = getLssRulesMap("backgrounds");
  const lookup = getLssRulesLookup("background_by_name");
  const item = pickRulesObjectByValue(map, lookup, value);
  return rulesBackgroundToGuide(item);
}

function getLssRaceGuide(value) {
  return getRulesRaceGuide(value) || getGuideFromCollection(LSS_RACE_GUIDES, value);
}

function getLssBackgroundGuide(value) {
  return getRulesBackgroundGuide(value) || getGuideFromCollection(LSS_BACKGROUND_GUIDES, value);
}

function getRulesRaceList() {
  const map = getLssRulesMap("races");
  if (!map) return [];
  return sortLssGuideList(Object.values(map).map(rulesRaceToGuide).filter(Boolean));
}

function getRulesBackgroundList() {
  const map = getLssRulesMap("backgrounds");
  if (!map) return [];
  return sortLssGuideList(Object.values(map).map(rulesBackgroundToGuide).filter(Boolean));
}

function getLssRaceOptionsHtml() {
  const rulesList = getRulesRaceList();
  const list = rulesList.length ? rulesList : LSS_RACE_GUIDES;
  return list.map((guide) => `<option value="${escapeHtml(guide.label)}"></option>`).join("");
}

function isLssGuideValueSelected(guide, selected = "") {
  const raw = normalizeGuideLookup(selected);
  if (!raw) return false;
  if (normalizeGuideLookup(guide?.label) === raw || normalizeGuideLookup(guide?.id) === raw) return true;
  return (guide?.aliases || []).some((alias) => normalizeGuideLookup(alias) === raw);
}

function getLssRaceSelectOptionsHtml(selected = "") {
  const rulesList = getRulesRaceList();
  const list = rulesList.length ? rulesList : LSS_RACE_GUIDES;
  const options = [`<option value="">Выбери расу</option>`];
  list.forEach((guide) => {
    const isSelected = isLssGuideValueSelected(guide, selected) ? "selected" : "";
    const sourceMark = guide?.sourceKind === "rules-json" ? "" : "";
    options.push(`<option value="${escapeHtml(guide.label)}" ${isSelected}>${escapeHtml(guide.label + sourceMark)}</option>`);
  });
  return options.join("");
}

function getLssBackgroundOptionsHtml() {
  const rulesList = getRulesBackgroundList();
  const list = rulesList.length ? rulesList : LSS_BACKGROUND_GUIDES;
  return list.map((guide) => `<option value="${escapeHtml(guide.label)}"></option>`).join("");
}

const LSS_CLASS_GUIDES = [
  {
    id: "barbarian",
    label: "Варвар",
    aliases: ["barbarian", "варвар", "варвары"],
    hitDie: 12,
    saves: ["str", "con"],
    primaryStats: ["str", "con", "dex"],
    armor: "Лёгкая и средняя броня, щиты",
    weapons: "Простое и воинское оружие",
    spellcasting: false,
    role: "жирный фронтлайн, ярость, силовые проверки",
    beginnerTip: "Сначала держи высокими Силу и Телосложение. Ловкость помогает КБ и инициативе.",
    level1: ["Ярость", "Защита без доспехов"],
  },
  {
    id: "bard",
    label: "Бард",
    aliases: ["bard", "бард", "барды"],
    hitDie: 8,
    saves: ["dex", "cha"],
    primaryStats: ["cha", "dex", "con"],
    armor: "Лёгкая броня",
    weapons: "Простое оружие, ручные арбалеты, длинные мечи, рапиры, короткие мечи",
    spellcasting: true,
    spellAbility: "cha",
    spellType: "полный заклинатель",
    role: "баффы, контроль, социальные сцены, поддержка",
    beginnerTip: "Харизма — твой мотор. Держи Ловкость и Телосложение не просевшими, чтобы не падать от первого чиха.",
    level1: ["Вдохновение барда", "Использование заклинаний"],
  },
  {
    id: "cleric",
    label: "Жрец",
    aliases: ["cleric", "жрец", "жрица", "клирик", "клерик"],
    hitDie: 8,
    saves: ["wis", "cha"],
    primaryStats: ["wis", "con", "str"],
    armor: "Лёгкая и средняя броня, щиты",
    weapons: "Простое оружие",
    spellcasting: true,
    spellAbility: "wis",
    spellType: "подготовленный полный заклинатель",
    role: "лечение, защита, священный урон, поддержка",
    beginnerTip: "Мудрость усиливает заклинания. Телосложение помогает держать концентрацию.",
    level1: ["Использование заклинаний", "Божественный домен"],
  },
  {
    id: "druid",
    label: "Друид",
    aliases: ["druid", "друид", "друидка"],
    hitDie: 8,
    saves: ["int", "wis"],
    primaryStats: ["wis", "con", "dex"],
    armor: "Лёгкая и средняя броня, щиты без металлического вайба",
    weapons: "Друидское оружие: посох, серп, копьё и близкие варианты",
    spellcasting: true,
    spellAbility: "wis",
    spellType: "подготовленный полный заклинатель",
    role: "контроль, лечение, природа, формы зверей позже",
    beginnerTip: "Мудрость — главное. Телосложение и Ловкость делают тебя живее в бою.",
    level1: ["Друидический язык", "Использование заклинаний"],
  },
  {
    id: "fighter",
    label: "Воин",
    aliases: ["fighter", "воин", "боец", "воитель", "воительница"],
    hitDie: 10,
    saves: ["str", "con"],
    primaryStats: ["str", "con", "dex"],
    armor: "Вся броня и щиты",
    weapons: "Простое и воинское оружие",
    spellcasting: false,
    role: "надёжный боец, оружие, броня, много атак позже",
    beginnerTip: "Выбери стиль: Сила для тяжёлого оружия/брони или Ловкость для дальнего боя/лёгкого билда.",
    level1: ["Боевой стиль", "Второе дыхание"],
  },
  {
    id: "monk",
    label: "Монах",
    aliases: ["monk", "монах", "монахиня"],
    hitDie: 8,
    saves: ["str", "dex"],
    primaryStats: ["dex", "wis", "con"],
    armor: "Без брони и щитов",
    weapons: "Простое оружие и короткие мечи",
    spellcasting: false,
    role: "мобильность, удары, контроль позиции",
    beginnerTip: "Ловкость и Мудрость дают урон/КБ. Телосложение нужно, чтобы не стать бумажным ниндзя.",
    level1: ["Защита без доспехов", "Боевые искусства"],
  },
  {
    id: "paladin",
    label: "Паладин",
    aliases: ["paladin", "паладин", "паладинка"],
    hitDie: 10,
    saves: ["wis", "cha"],
    primaryStats: ["str", "cha", "con"],
    armor: "Вся броня и щиты",
    weapons: "Простое и воинское оружие",
    spellcasting: true,
    spellAbility: "cha",
    spellType: "полузаклинатель со 2 уровня",
    role: "танк, бурст, ауры, святая кувалда по проблемам",
    beginnerTip: "Сила бьёт, Харизма питает ауры и заклинания, Телосложение держит тебя на ногах.",
    level1: ["Божественное чувство", "Наложение рук"],
  },
  {
    id: "ranger",
    label: "Следопыт",
    aliases: ["ranger", "следопыт", "рейнджер"],
    hitDie: 10,
    saves: ["str", "dex"],
    primaryStats: ["dex", "wis", "con"],
    armor: "Лёгкая и средняя броня, щиты",
    weapons: "Простое и воинское оружие",
    spellcasting: true,
    spellAbility: "wis",
    spellType: "полузаклинатель со 2 уровня",
    role: "выживание, разведка, дальний бой, охота",
    beginnerTip: "Ловкость обычно решает атаку и КБ, Мудрость — навыки и заклинания.",
    level1: ["Избранный враг", "Исследователь природы"],
  },
  {
    id: "rogue",
    label: "Плут",
    aliases: ["rogue", "плут", "вор", "разбойник", "разбойница"],
    hitDie: 8,
    saves: ["dex", "int"],
    primaryStats: ["dex", "con", "cha"],
    armor: "Лёгкая броня",
    weapons: "Простое оружие, ручные арбалеты, длинные мечи, рапиры, короткие мечи",
    spellcasting: false,
    role: "скрытность, взлом, точный урон, экспертиза",
    beginnerTip: "Ловкость — главный стат. Скрытность, Ловкость рук и Восприятие почти всегда полезны.",
    level1: ["Экспертиза", "Скрытая атака", "Воровской жаргон"],
  },
  {
    id: "sorcerer",
    label: "Чародей",
    aliases: ["sorcerer", "чародей", "чародейка", "сорк", "сорцерер"],
    hitDie: 6,
    saves: ["con", "cha"],
    primaryStats: ["cha", "con", "dex"],
    armor: "Без брони",
    weapons: "Кинжалы, дротики, пращи, посохи, лёгкие арбалеты",
    spellcasting: true,
    spellAbility: "cha",
    spellType: "полный заклинатель",
    role: "магия через Харизму, гибкие заклинания, сильный каст",
    beginnerTip: "Харизма — урон и сложность спасбросков. Телосложение помогает концентрации.",
    level1: ["Использование заклинаний", "Чародейское происхождение"],
  },
  {
    id: "warlock",
    label: "Колдун",
    aliases: ["warlock", "колдун", "ведьмак", "варлок"],
    hitDie: 8,
    saves: ["wis", "cha"],
    primaryStats: ["cha", "con", "dex"],
    armor: "Лёгкая броня",
    weapons: "Простое оружие",
    spellcasting: true,
    spellAbility: "cha",
    spellType: "магия договора, мало ячеек, но они быстро восстанавливаются",
    role: "стабильный магический урон, договор, странные силы",
    beginnerTip: "Харизма — главное. Eldritch Blast-логика: меньше ячеек, больше стабильности.",
    level1: ["Покровитель", "Магия договора"],
  },
  {
    id: "wizard",
    label: "Волшебник",
    aliases: ["wizard", "волшебник", "волшебница", "маг", "магичка"],
    hitDie: 6,
    saves: ["int", "wis"],
    primaryStats: ["int", "dex", "con"],
    armor: "Без брони",
    weapons: "Кинжалы, дротики, пращи, посохи, лёгкие арбалеты",
    spellcasting: true,
    spellAbility: "int",
    spellType: "подготовка из книги заклинаний",
    role: "контроль, урон, утилити, самая широкая магическая коробка инструментов",
    beginnerTip: "Интеллект — главный. Ловкость даёт КБ, Телосложение помогает выжить и держать концентрацию.",
    level1: ["Использование заклинаний", "Магическое восстановление"],
  },
  {
    id: "artificer",
    label: "Изобретатель",
    aliases: ["artificer", "изобретатель", "артифисер", "артефактор"],
    hitDie: 8,
    saves: ["con", "int"],
    primaryStats: ["int", "con", "dex"],
    armor: "Лёгкая и средняя броня, щиты",
    weapons: "Простое оружие",
    spellcasting: true,
    spellAbility: "int",
    spellType: "полузаклинатель через Интеллект",
    role: "магия через инструменты, ремесло, поддержка, инфузии позже",
    beginnerTip: "Интеллект — механика и заклинания. Телосложение и Ловкость помогают жить.",
    level1: ["Магическое ремесло", "Использование заклинаний"],
  },
];


// Compact constructor choices are sourced from current bestiary preview data.
// We keep only labels/ids here: full mechanics remain in Энциклопедия/Бестиарий.
const LSS_SUBCLASS_GUIDES = {
  "bard": [
    {
      "id": "kollegiya_doblesti",
      "label": "Коллегия доблести",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_znaniy",
      "label": "Коллегия знаний",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_mechey",
      "label": "Коллегия мечей",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_ocharovaniya",
      "label": "Коллегия очарования",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_shepotov",
      "label": "Коллегия шёпотов",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_krasnorechiya",
      "label": "Коллегия красноречия",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_sozidaniya",
      "label": "Коллегия созидания",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kollegiya_duhov",
      "label": "Коллегия духов",
      "sourceGroup": "Коллегии бардов",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "barbarian": [
    {
      "id": "put_berserka",
      "label": "Путь берсерка",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_totemnogo_voina",
      "label": "Путь тотемного воина",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_bushuyuschego_v_boyu",
      "label": "Путь бушующего в бою",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_predka_hranitelya",
      "label": "Путь предка-хранителя",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_fanatika",
      "label": "Путь фанатика",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_dikoy_magii",
      "label": "Путь дикой магии",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_velikana",
      "label": "Путь великана",
      "sourceGroup": "Пути дикости",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "fighter": [
    {
      "id": "master_boevyh_iskusstv",
      "label": "Мастер боевых искусств",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "misticheskiy_rytsar",
      "label": "Мистический рыцарь",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "chempion",
      "label": "Чемпион",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "rytsar_purpurnogo_drakona",
      "label": "Рыцарь Пурпурного дракона",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kavalerist",
      "label": "Кавалерист",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "misticheskiy_luchnik",
      "label": "Мистический лучник",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "samuray",
      "label": "Самурай",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "rytsar_eha",
      "label": "Рыцарь Эха",
      "sourceGroup": "Воинские архетипы",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "wizard": [
    {
      "id": "shkola_voploscheniya",
      "label": "Школа Воплощения",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_vyzova",
      "label": "Школа Вызова",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_illyuzii",
      "label": "Школа Иллюзии",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_nekromantii",
      "label": "Школа Некромантии",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_ocharovaniya",
      "label": "Школа Очарования",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_preobrazovaniya",
      "label": "Школа Преобразования",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shkola_proritsaniya",
      "label": "Школа Прорицания",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "voennaya_magiya",
      "label": "Военная магия",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "magiya_hronurgii",
      "label": "Магия хронургии",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "magiya_graviturgii",
      "label": "Магия гравитургии",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "orden_pistsov",
      "label": "Орден писцов",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "pesn_klinka",
      "label": "Песнь клинка",
      "sourceGroup": "Магические традиции",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "druid": [
    {
      "id": "krug_zemli",
      "label": "Круг земли",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_luny",
      "label": "Круг луны",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_pastyrya",
      "label": "Круг пастыря",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_snov",
      "label": "Круг снов",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_dikogo_ognya",
      "label": "Круг дикого огня",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_zvezd",
      "label": "Круг звёзд",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "krug_spor",
      "label": "Круг спор",
      "sourceGroup": "Круги друидов",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "cleric": [
    {
      "id": "domen_buri",
      "label": "Домен бури",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_voyny",
      "label": "Домен войны",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_zhizni",
      "label": "Домен жизни",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_znaniy",
      "label": "Домен знаний",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_obmana",
      "label": "Домен обмана",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_prirody",
      "label": "Домен природы",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_sveta",
      "label": "Домен света",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_smerti",
      "label": "Домен смерти",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_magii",
      "label": "Домен магии",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_kuzni",
      "label": "Домен кузни",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_upokoeniya",
      "label": "Домен упокоения",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_mira",
      "label": "Домен мира",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_poryadka",
      "label": "Домен порядка",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_sumerek",
      "label": "Домен сумерек",
      "sourceGroup": "Божественные домены",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "oketra_domen_splochennosti",
      "label": "Окетра: Домен сплочённости",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "ronas_domen_sily",
      "label": "Ронас: Домен силы",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "bontu_domen_ambitsiy",
      "label": "Бонту: Домен амбиций",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "hazoret_domen_rveniya",
      "label": "Хазорет: Домен рвения",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_goroda",
      "label": "Домен города",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_zaschity",
      "label": "Домен защиты",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_sudby",
      "label": "Домен судьбы",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_razuma",
      "label": "Домен разума",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_verhovnyh_vladyk",
      "label": "Домен Верховных владык",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_krovi",
      "label": "Домен крови",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_luny",
      "label": "Домен луны",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_uzhasa",
      "label": "Домен ужаса",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_inkvizitsii",
      "label": "Домен инквизиции",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_stremleniya",
      "label": "Домен стремления",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_stihiy",
      "label": "Домен стихий",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_istrebleniya",
      "label": "Домен Истребления",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_apokalipsisa",
      "label": "Домен апокалипсиса",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_goloda",
      "label": "Домен голода",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_gory",
      "label": "Домен горы",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_drakona",
      "label": "Домен дракона",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_koshki",
      "label": "Домен кошки",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_labirinta",
      "label": "Домен лабиринта",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_mehanizmov",
      "label": "Домен механизмов",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_okeana",
      "label": "Домен океана",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_ohoty",
      "label": "Домен охоты",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_piva",
      "label": "Домен пива",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_prorochestva",
      "label": "Домен пророчества",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_pustoty",
      "label": "Домен пустоты",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_puteshestviya",
      "label": "Домен путешествия",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_skorosti",
      "label": "Домен скорости",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_spravedlivosti",
      "label": "Домен справедливости",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_tmy",
      "label": "Домен тьмы",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_hranitelya",
      "label": "Домен Хранителя",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_nochi",
      "label": "Домен ночи",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "domen_obschiny",
      "label": "Домен общины",
      "sourceGroup": "Божественные домены из «Plane Shift: Amonkhet»",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "artificer": [
    {
      "id": "alhimik",
      "label": "Алхимик",
      "sourceGroup": "Специализации изобретателя",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "artillerist",
      "label": "Артиллерист",
      "sourceGroup": "Специализации изобретателя",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "boevoy_kuznets",
      "label": "Боевой кузнец",
      "sourceGroup": "Специализации изобретателя",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "bronnik",
      "label": "Бронник",
      "sourceGroup": "Специализации изобретателя",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "warlock": [
    {
      "id": "arhifeya",
      "label": "Архифея",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "ischadie",
      "label": "Исчадие",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "velikiy_drevniy",
      "label": "Великий Древний",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "bessmertnyy",
      "label": "Бессмертный",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "vedmovskoy_klinok",
      "label": "Ведьмовской клинок",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "nebozhitel",
      "label": "Небожитель",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "bezdonnyy",
      "label": "Бездонный",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "geniy",
      "label": "Гений",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "nezhit",
      "label": "Нежить",
      "sourceGroup": "Потусторонние покровители",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "monk": [
    {
      "id": "put_otkrytoy_ladoni",
      "label": "Путь открытой ладони",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_teni",
      "label": "Путь тени",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_chetyreh_stihiy",
      "label": "Путь четырёх стихий",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_dolgoy_smerti",
      "label": "Путь долгой смерти",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_kenseya",
      "label": "Путь кэнсэя",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_pyanogo_mastera",
      "label": "Путь пьяного мастера",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_solnechnoy_dushi",
      "label": "Путь солнечной души",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_miloserdiya",
      "label": "Путь милосердия",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "put_voshodyaschego_drakona",
      "label": "Путь восходящего дракона",
      "sourceGroup": "МОНАШЕСКИЕ ОРДЕНЫ",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "paladin": [
    {
      "id": "klyatva_predannosti",
      "label": "Клятва преданности",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_drevnih",
      "label": "Клятва древних",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_mesti",
      "label": "Клятва мести",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatvoprestupnik",
      "label": "Клятвопреступник",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_korony",
      "label": "Клятва короны",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_iskupleniya",
      "label": "Клятва искупления",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_pokoreniya",
      "label": "Клятва покорения",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_slavy",
      "label": "Клятва славы",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klyatva_smotriteley",
      "label": "Клятва смотрителей",
      "sourceGroup": "НАРУШЕНИЕ КЛЯТВЫ",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "rogue": [
    {
      "id": "vor",
      "label": "Вор",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "ubiytsa",
      "label": "Убийца",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "duelyant",
      "label": "Дуэлянт",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "kombinator",
      "label": "Комбинатор",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "skaut",
      "label": "Скаут",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "syschik",
      "label": "Сыщик",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "fantom",
      "label": "Фантом",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "klinok_dushi",
      "label": "Клинок души",
      "sourceGroup": "Архетипы плута",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "ranger": [
    {
      "id": "ohotnik",
      "label": "Охотник",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "povelitel_zverey",
      "label": "Повелитель зверей",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "sputniki_povelitelya_zverey",
      "label": "Спутники повелителя зверей",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "strannik_gorizonta",
      "label": "Странник горизонта",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "sumrachnyy_ohotnik",
      "label": "Сумрачный охотник",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "ubiytsa_chudovisch",
      "label": "Убийца чудовищ",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "strannik_fey",
      "label": "Странник фей",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "hranitel_roya",
      "label": "Хранитель роя",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "naezdnik_na_dreyke",
      "label": "Наездник на дрейке",
      "sourceGroup": "Архетипы следопыта",
      "source": "bestiary/classes_bestiari_preview"
    }
  ],
  "sorcerer": [
    {
      "id": "nasledie_drakoney_krovi",
      "label": "Наследие драконьей крови",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "dikaya_magiya",
      "label": "Дикая магия",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "bozhestvennaya_dusha",
      "label": "Божественная душа",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "tenevaya_magiya",
      "label": "Теневая магия",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "shtormovoe_koldovstvo",
      "label": "Штормовое колдовство",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "aberrantnyy_razum",
      "label": "Аберрантный разум",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "zavodnaya_dusha",
      "label": "Заводная душа",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    },
    {
      "id": "lunnoe_charodeystvo",
      "label": "Лунное чародейство",
      "sourceGroup": "Происхождения чародея",
      "source": "bestiary/classes_bestiari_preview"
    }
  ]
};

const LSS_SUBRACE_GUIDES = {
  "human": [
    {
      "id": "human-standard",
      "label": "Обычный человек",
      "source": "bestiary/races_bestiari_preview",
      "note": "PHB базовый вариант: +1 ко всем характеристикам"
    },
    {
      "id": "human-variant",
      "label": "Вариант человека",
      "source": "lss-rules-review",
      "note": "Опциональное правило: черта + навыки, автосбор позже"
    }
  ],
  "elf": [
    {
      "id": "high-elf",
      "label": "Высший эльф",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Интеллект, заговор волшебника"
    },
    {
      "id": "wood-elf",
      "label": "Лесной эльф",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Мудрость, скорость 35 фт."
    },
    {
      "id": "drow",
      "label": "Тёмный эльф (дроу)",
      "aliases": [
        "Дроу"
      ],
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Харизма, магия дроу"
    }
  ],
  "dwarf": [
    {
      "id": "hill-dwarf",
      "label": "Холмовой дварф",
      "source": "lss-rules-review",
      "note": "+1 Мудрость, +1 HP за уровень"
    },
    {
      "id": "mountain-dwarf",
      "label": "Горный дварф",
      "source": "lss-rules-review",
      "note": "+2 Сила, владение лёгкой/средней бронёй"
    },
    {
      "id": "duergar",
      "label": "Дуэргар",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника, требует проверки стола"
    }
  ],
  "gnome": [
    {
      "id": "forest-gnome",
      "label": "Лесной гном",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Ловкость, малая иллюзия"
    },
    {
      "id": "rock-gnome",
      "label": "Скальный гном",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Телосложение, ремесленные знания"
    },
    {
      "id": "deep-gnome",
      "label": "Глубинный гном (свирфнеблин)",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника"
    }
  ],
  "halfling": [
    {
      "id": "lightfoot-halfling",
      "label": "Легконогий",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Харизма, скрытность за существами"
    },
    {
      "id": "stout-halfling",
      "label": "Коренастый",
      "source": "bestiary/races_bestiari_preview",
      "note": "+1 Телосложение, стойкость к ядам"
    }
  ],
  "half-elf": [
    {
      "id": "half-elf-standard",
      "label": "Обычный полуэльф",
      "source": "bestiary/races_bestiari_preview",
      "note": "Харизма +2 и два других +1 на выбор"
    },
    {
      "id": "half-elf-faerun",
      "label": "Полуэльф Фаэруна (SCAG)",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника, требует проверки стола"
    }
  ],
  "tiefling": [
    {
      "id": "tiefling-standard",
      "label": "Обычный тифлинг",
      "source": "bestiary/races_bestiari_preview",
      "note": "PHB наследие, Харизма +2, Интеллект +1"
    }
  ],
  "dragonborn": [
    {
      "id": "dragonborn-standard",
      "label": "Обычный драконорождённый",
      "source": "bestiary/races_bestiari_preview",
      "note": "тип дракона лучше вынести отдельным полем позже"
    },
    {
      "id": "chromatic-dragonborn",
      "label": "Цветной драконорождённый (FTD)",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника, требует проверки стола"
    },
    {
      "id": "metallic-dragonborn",
      "label": "Металлический драконорождённый (FTD)",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника, требует проверки стола"
    },
    {
      "id": "gem-dragonborn",
      "label": "Самоцветный драконорождённый (FTD)",
      "source": "bestiary/races_bestiari_preview",
      "note": "вариант из справочника, требует проверки стола"
    }
  ],
  "half-orc": [
    {
      "id": "half-orc-standard",
      "label": "Обычный полуорк",
      "source": "bestiary/races_bestiari_preview",
      "note": "Сила +2, Телосложение +1"
    }
  ]
};


function normalizeGuideLookup(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/g, " ")
    .trim();
}

function getRulesClassGuide(value) {
  const map = getLssRulesMap("classes");
  const lookup = getLssRulesLookup("class_by_name");
  const item = pickRulesObjectByValue(map, lookup, value);
  return rulesClassToGuide(item);
}

function getLssClassGuide(value) {
  return getRulesClassGuide(value) || getGuideFromCollection(LSS_CLASS_GUIDES, value);
}

function getRulesClassList() {
  const map = getLssRulesMap("classes");
  if (!map) return [];
  return sortLssGuideList(Object.values(map).map(rulesClassToGuide).filter(Boolean));
}

function getLssClassOptionsHtml() {
  const rulesList = getRulesClassList();
  const list = rulesList.length ? rulesList : LSS_CLASS_GUIDES;
  return list
    .map((guide) => `<option value="${escapeHtml(guide.label)}"></option>`)
    .join("");
}

function renderLssPreservedChoiceOption(selected = "", matched = false, label = "Сохранено вручную") {
  const value = String(selected || "").trim();
  if (!value || matched) return "";
  return `<option value="${escapeHtml(value)}" selected>${escapeHtml(value)} • ${escapeHtml(label)}</option>`;
}

function getLssClassSelectOptionsHtml(selected = "") {
  const rulesList = getRulesClassList();
  const list = rulesList.length ? rulesList : LSS_CLASS_GUIDES;
  const options = [`<option value="">Выбери класс</option>`];
  let matched = false;
  list.forEach((guide) => {
    const isSelected = isLssGuideValueSelected(guide, selected);
    if (isSelected) matched = true;
    options.push(`<option value="${escapeHtml(guide.label)}" ${isSelected ? "selected" : ""}>${escapeHtml(guide.label)}</option>`);
  });
  options.push(renderLssPreservedChoiceOption(selected, matched));
  return options.join("");
}

function getLssBackgroundSelectOptionsHtml(selected = "") {
  const rulesList = getRulesBackgroundList();
  const list = rulesList.length ? rulesList : LSS_BACKGROUND_GUIDES;
  const options = [`<option value="">Выбери предысторию</option>`];
  let matched = false;
  list.forEach((guide) => {
    const isSelected = isLssGuideValueSelected(guide, selected);
    if (isSelected) matched = true;
    options.push(`<option value="${escapeHtml(guide.label)}" ${isSelected ? "selected" : ""}>${escapeHtml(guide.label)}</option>`);
  });
  options.push(renderLssPreservedChoiceOption(selected, matched));
  return options.join("");
}

function getLssSubclassesForClass(className) {
  const guide = getLssClassGuide(className);
  if (!guide) return [];
  if (Array.isArray(guide.subclasses) && guide.subclasses.length) {
    return sortLssGuideList(guide.subclasses.map((item) => rulesSubclassToGuide(item, guide)).filter(entry => entry && normalizeGuideLookup(entry.label) !== normalizeGuideLookup("Боевые стили")));
  }
  return Array.isArray(LSS_SUBCLASS_GUIDES[guide.id]) ? LSS_SUBCLASS_GUIDES[guide.id] : [];
}

function getLssSubclassGuide(className, subclassName) {
  const raw = normalizeGuideLookup(subclassName);
  if (!raw) return null;
  return getLssSubclassesForClass(className).find((item) => {
    if (normalizeGuideLookup(item.label) === raw || normalizeGuideLookup(item.id) === raw) return true;
    return (item.aliases || []).some((alias) => normalizeGuideLookup(alias) === raw);
  }) || null;
}

function getLssSubclassOptionsHtml(className) {
  return getLssSubclassesForClass(className)
    .map((item) => `<option value="${escapeHtml(item.label)}"></option>`)
    .join("");
}

function getLssSubclassSelectOptionsHtml(className, selected = "") {
  const subclasses = getLssSubclassesForClass(className);
  const label = className ? "Подкласс не выбран" : "Сначала выбери класс";
  const options = [`<option value="">${escapeHtml(label)}</option>`];
  let matched = false;
  subclasses.forEach((item) => {
    const isSelected = isLssGuideValueSelected(item, selected);
    if (isSelected) matched = true;
    options.push(`<option value="${escapeHtml(item.label)}" ${isSelected ? "selected" : ""}>${escapeHtml(item.label)}</option>`);
  });
  options.push(renderLssPreservedChoiceOption(selected, matched));
  return options.join("");
}

function getLssSubracesForRace(raceName) {
  const guide = getLssRaceGuide(raceName);
  if (!guide) return [];
  if (Array.isArray(guide.subraces) && guide.subraces.length) {
    return sortLssGuideList(guide.subraces);
  }
  return Array.isArray(LSS_SUBRACE_GUIDES[guide.id]) ? LSS_SUBRACE_GUIDES[guide.id] : [];
}

function getLssSubraceGuide(raceName, subraceName) {
  const raw = normalizeGuideLookup(subraceName);
  if (!raw) return null;
  return getLssSubracesForRace(raceName).find((item) => {
    if (normalizeGuideLookup(item.label) === raw || normalizeGuideLookup(item.id) === raw) return true;
    return (item.aliases || []).some((alias) => normalizeGuideLookup(alias) === raw);
  }) || null;
}

function getLssSubraceOptionsHtml(raceName) {
  return getLssSubracesForRace(raceName)
    .map((item) => `<option value="${escapeHtml(item.label)}"></option>`)
    .join("");
}

function getLssSubraceSelectOptionsHtml(raceName, selected = "") {
  const subraces = getLssSubracesForRace(raceName);
  const label = raceName ? "Подраса не выбрана" : "Сначала выбери расу";
  const options = [`<option value="">${escapeHtml(label)}</option>`];
  let matched = false;
  subraces.forEach((item) => {
    const isSelected = isLssGuideValueSelected(item, selected);
    if (isSelected) matched = true;
    options.push(`<option value="${escapeHtml(item.label)}" ${isSelected ? "selected" : ""}>${escapeHtml(item.label)}</option>`);
  });
  options.push(renderLssPreservedChoiceOption(selected, matched));
  return options.join("");
}

function getLssSourceLabel(source) {
  const raw = String(source || "").toLowerCase();
  if (raw.includes("lss_constructor_rules")) return "LSS rules JSON";
  if (raw.includes("dnd.su/class") || raw.includes("bestiary/classes")) return "Бестиарий: классы";
  if (raw.includes("dnd.su/race") || raw.includes("bestiary/races")) return "Бестиарий: расы";
  if (raw.includes("dnd.su/background") || raw.includes("background")) return "Бестиарий: предыстории";
  if (raw.includes("lss-rules")) return "LSS rules review";
  return source ? String(source) : "локальный справочник LSS";
}

function renderLssChoiceHint(title, item, fallback = "") {
  if (!item && !fallback) return "";
  const text = item?.note || item?.sourceGroup || fallback;
  const source = item?.source ? ` • ${getLssSourceLabel(item.source)}` : "";
  return `
    <div class="meta-item" style="white-space:normal; justify-content:flex-start; margin-top:6px; font-size:.78rem;">
      <strong>${escapeHtml(title)}:</strong>&nbsp;${escapeHtml(text || "выбрано вручную")}${escapeHtml(source)}
    </div>
  `;
}

function renderLssSubclassHint(className, subclassName, level = 1) {
  const guide = getLssClassGuide(className);
  if (!guide) return renderLssChoiceHint("Подкласс", null, "сначала выбери класс");
  const unlock = getSubclassUnlockLevel(guide.id);
  const current = Math.max(1, toNumber(level, 1));
  const item = getLssSubclassGuide(className, subclassName);
  const status = current >= unlock ? `доступен с ${unlock} уровня` : `откроется на ${unlock} уровне`;
  if (item) return renderLssChoiceHint("Подкласс", item, status);
  return renderLssChoiceHint("Подкласс", null, `${status}`);
}

function renderLssSubraceHint(raceName, subraceName) {
  const raceGuide = getLssRaceGuide(raceName);
  if (!raceGuide) return renderLssChoiceHint("Подраса", null, "сначала выбери расу");
  const item = getLssSubraceGuide(raceName, subraceName);
  if (item) return renderLssChoiceHint("Подраса", item, "подраса выбрана");
  const count = getLssSubracesForRace(raceName).length;
  return renderLssChoiceHint("Подраса", null, count ? `есть ${count} вариантов из справочника; можно выбрать позже` : "для этой расы подраса не обязательна");
}

function getProficiencyBonusByLevel(level) {
  const lvl = Math.max(1, Math.min(20, toNumber(level, 1)));
  return 2 + Math.floor((lvl - 1) / 4);
}

function formatStatList(keys = []) {
  return keys.map((key) => STAT_LABELS[key] || String(key || "").toUpperCase()).join(", ");
}

function formatSkillList(keys = []) {
  return (keys || []).map((key) => SKILL_LABELS[key] || capitalizeRu(key)).join(", ");
}

function getSubclassUnlockLevel(classId) {
  const guide = getLssClassGuide(classId);
  if (guide?.subclassChoiceLevel) return guide.subclassChoiceLevel;
  const levels = {
    cleric: 1,
    sorcerer: 1,
    warlock: 1,
    wizard: 2,
    druid: 2,
    bard: 3,
    barbarian: 3,
    fighter: 3,
    monk: 3,
    paladin: 3,
    ranger: 3,
    rogue: 3,
    artificer: 3,
  };
  return levels[classId] || 3;
}

function getSubclassHint(className, level = 1) {
  const guide = getLssClassGuide(className);
  if (!guide) return "выбери класс, чтобы понять, когда открывается подкласс";
  const unlock = getSubclassUnlockLevel(guide.id);
  const current = Math.max(1, toNumber(level, 1));
  if (current >= unlock) return `подкласс уже доступен: выбери архетип/домен/школу по ${unlock} уровню`;
  return `подкласс откроется на ${unlock} уровне`;
}

function readLssChoiceControlValue(id, fallback = "") {
  const el = getSection(id);
  const rawValue = String(el?.value || "").trim();
  if (rawValue) return rawValue;

  // На случай старых select/input состояний: если value пустой, но выбранная опция не placeholder,
  // берём видимый текст. Это защищает панели источников от "выбери расу" при уже выбранном значении.
  if (el?.tagName === "SELECT") {
    const opt = el.selectedOptions?.[0];
    const text = String(opt?.textContent || "").replace(/•\s*сохранено вручную/i, "").trim();
    const placeholder = /^(выбери|сначала|подкласс не выбран|подраса не выбрана|предыстория не выбрана)/i;
    if (text && !placeholder.test(text)) return text;
    if (opt && id.startsWith("lssQuick")) return "";
  }

  return String(fallback || "").trim();
}

function getLssChoiceControlIds(mode = "quick") {
  const isEdit = mode === "edit";
  return {
    className: isEdit ? "lssEdit_charClass" : "lssQuickCreateClass",
    subclassName: isEdit ? "lssEdit_charSubclass" : "lssQuickCreateSubclass",
    raceName: isEdit ? "lssEdit_race" : "lssQuickCreateRace",
    subraceName: isEdit ? "lssEdit_subrace" : "lssQuickCreateSubrace",
    backgroundName: isEdit ? "lssEdit_background" : "lssQuickCreateBackground",
  };
}

function syncLssChoiceSnapshot(mode = "quick") {
  const ids = getLssChoiceControlIds(mode);
  const snapshot = {};
  Object.entries(ids).forEach(([key, id]) => {
    snapshot[key] = readLssChoiceControlValue(id, "");
  });
  if (mode === "edit") LSS_STATE.editChoiceSnapshot = snapshot;
  else LSS_STATE.quickChoiceSnapshot = snapshot;
  return snapshot;
}

function getFormSelectionContext(mode = "quick") {
  const isEdit = mode === "edit";
  const info = LSS_STATE.profile?.info || {};
  const snapshot = mode === "edit" ? (LSS_STATE.editChoiceSnapshot || {}) : (LSS_STATE.quickChoiceSnapshot || {});
  const ids = getLssChoiceControlIds(mode);
  return {
    mode,
    className: readLssChoiceControlValue(ids.className, snapshot.className || unwrapValue(info.charClass, "")),
    subclassName: readLssChoiceControlValue(ids.subclassName, snapshot.subclassName || unwrapValue(info.charSubclass, "")),
    raceName: readLssChoiceControlValue(ids.raceName, snapshot.raceName || unwrapValue(info.race, "")),
    subraceName: readLssChoiceControlValue(ids.subraceName, snapshot.subraceName || unwrapValue(info.subrace, "")),
    backgroundName: readLssChoiceControlValue(ids.backgroundName, snapshot.backgroundName || unwrapValue(info.background, "")),
  };
}

function getSelectedMechanicsGuides(mode = "quick") {
  const ctx = getFormSelectionContext(mode);
  const guides = {
    ...ctx,
    classGuide: getLssClassGuide(ctx.className),
    subclassGuide: getLssSubclassGuide(ctx.className, ctx.subclassName),
    raceGuide: getLssRaceGuide(ctx.raceName),
    subraceGuide: getLssSubraceGuide(ctx.raceName, ctx.subraceName),
    backgroundGuide: getLssBackgroundGuide(ctx.backgroundName),
  };
  const start = mode==="quick" ? readStart(guides) : LSS_STATE.profile?.starting_origin;
  if (start && start.kind===startKind(guides)) {
    guides.start=start;
  }
  guides.raceGuide=startRace(guides.raceGuide,guides.start,guides.subraceName);
  return guides;
}

function creationContext() {
  const g=getSelectedMechanicsGuides("quick");
  return {...g,raceGuide:getLssRaceGuide(g.raceName)};
}

function refreshLanguages() {
  const root=getSection("lssLanguages"),size=getSection("lssQuickCreateSize");
  if(!root) return;
  const g=creationContext();
  const {known,slots,notes,sizes}=lineageChoices(g);

  const prev=new Map([...root.querySelectorAll("select")].map(el=>[el.dataset.slot,el.value]));
  const sizeKey=[g.raceName,g.subraceName].join("/");
  const previous=size.dataset.scope===sizeKey?size.dataset.chosen:"";
  size.dataset.scope=sizeKey;
  size.innerHTML=sizes ? sizes.map(v=>`<option value="${v}">${normalizeSize(v)}</option>`).join("") : getSizeOptionsHtml(size.value);
  if(previous && (!sizes || sizes.includes(previous))) size.value=previous;
  size.dataset.chosen=size.value;
  size.onchange=()=>{size.dataset.chosen=size.value};
  size.disabled=sizes?.length===1;
  getSection("lssSizeHelp").textContent=sizes ? sizes.length===1 ? "Определяет раса" : "Выберите один из двух" : "Сверьте с описанием расы";
  const used=new Set(known);
  const fields=slots.map((source,i)=>{
    const slot=source+"-"+slots.slice(0,i).filter(s=>s===source).length;
    const value=prev.get(slot);
    const chosen=value&&!used.has(value)?value:"";
    if(chosen) used.add(chosen);
    return {slot,source,chosen};
  });

  root.innerHTML=`<h4>Языки</h4>
    <p>${known.length?"Уже известны • "+escapeHtml(known.join(", ")):"Выберите расу или уточните языки у мастера."}</p>
    ${fields.length?`<div class="lss-pick-fields">${fields.map(({slot,source,chosen})=>`<label>${escapeHtml(source)} · ещё один
      <select data-slot="${escapeHtml(slot)}"><option value="">Выберите язык</option>${languages.map((lang,i)=>`<option value="${lang}" ${lang===chosen?"selected":used.has(lang)?"disabled":""}>${lang}${i>=8?" · с мастером":""}</option>`).join("")}</select></label>`).join("")}</div>`:""}
    ${notes.map(t=>`<p>${escapeHtml(t)}</p>`).join("")}`;
  root.onchange=e=>{const index=[...root.querySelectorAll("select")].indexOf(e.target);refreshLanguages();root.querySelectorAll("select")[index]?.focus({preventScroll:true})};
  return [...used];
}

function creationItem(token) {
  const [id,n]=token.split(":");
  const item=id.startsWith("@")?null:findLssCatalogItem("phb_"+id);
  return {catalog_id:item?.id||"",name:item?.name||(id.startsWith("@")?id.slice(1):""),quantity:Number(n||1),custom:!item};
}

function explainStartingItem(entry) {
  const {weapon:w,armor:a,id}=entry;
  const lines=[];
  if(w?.damage?.raw){
    const melee=w.combat_role==="melee";
    const hand={one_handed:"одна рука",two_handed:"две руки",versatile:"можно держать двумя руками"}[w.handedness];
    lines.push([melee?"Ближний бой":"Дальний бой",hand].filter(Boolean).join(" · "));
    lines.push("Урон при попадании — "+w.damage.raw+".");
    if(w.properties_raw&&w.properties_raw!=="—") lines.push(w.properties_raw+".");
    if(melee&&!/фехтов/i.test(w.properties_raw||"")) {
      const str=statMod(getCurrentFormStatValue("quick","str"));
      lines.push("К обычной атаке и урону добавьте модификатор Силы ("+formatSigned(str)+"). Владение оружием даёт бонус мастерства к броску атаки.");
    }
  }
  if(a){
    if(a.armor_class_text) lines.push("Класс защиты — "+a.armor_class_text+".");
    if(a.stealth_disadvantage) lines.push("Помеха на проверки Скрытности.");
    if(a.strength_required) lines.push("Требуется Сила "+a.strength_required+".");
  }
  if(["phb_holy_symbol_amulet","phb_reliquary","phb_emblem"].includes(id)){
    lines.push("Священный символ жреца или паладина. Заменяет материальные компоненты без указанной цены, если заклинание их не расходует.",
      "Держите символ в руке, носите на виду или разместите на щите.");
  }
  if(id==="phb_shield") lines.push("Даёт +2 к КД, пока вы держите щит в одной руке.");
  if(!lines.length) lines.push(entry.description||entry.summary||entry.display_group);
  if(entry.weight?.lb!=null) lines.push("Вес · "+entry.weight.lb+" фнт.");
  return lines.filter(Boolean).join(" ");
}

function refreshCombatHelp() {
  const panel=getSection("lssBattleHelp");
  if(!panel) return;
  const ctx=getFormHpContext("quick");
  const die=Number(ctx.hitDie.slice(1)), first=Math.max(1,die+ctx.conMod);
  const gain=Math.max(1,getHitDieAverage(die)+ctx.conMod);
  const average=getAverageHpForLevel(ctx.hitDie,ctx.level,ctx.conMod);
  const dex=statMod(getCurrentFormStatValue("quick","dex"));
  const ac=getSection("lssQuickCreateAc");
  const extra={monk:"wis",barbarian:"con"}[getLssClassGuide(ctx.className)?.id];
  const extraMod=extra?statMod(getCurrentFormStatValue("quick",extra)):0;
  const natural=10+dex+Math.max(0,extraMod);
  ac.oninput=()=>{ac.dataset.manual="1"};
  if(!ac.dataset.manual) ac.value=String(natural);
  const formula="10 "+formatSigned(dex)+" (Ловкость)"+(extraMod>0?" "+formatSigned(extraMod)+" ("+STAT_LABELS[extra]+")":"");
  const value=key=>Number(getSection("lssQuickCreate"+key).value);
  const prof=getProficiencyBonusByLevel(ctx.level);
  const row=(title,n,help)=>`<article><h5>${title}</h5><b>${n}</b><p>${help}</p></article>`;
  panel.innerHTML=[
    row("Хиты",value("Hp")+" / "+value("HpMax"),"Кость к"+die+", Телосложение "+formatSigned(ctx.conMod)+". На 1-м уровне "+first+" хитов."+(ctx.level>1?" Затем по "+gain+" за уровень.":"")+" По среднему — "+average+"."),
    row("Класс защиты",value("Ac"),(ac.dataset.manual?"Задано вручную. ":"")+"Без доспехов "+formula+" = "+natural+". Для попадания врагу нужен результат не ниже КД. Вещи в рюкзаке не надеты."),
    row("Инициатива",formatSigned(value("Initiative")),"Определяет очередь хода. К броску к20 добавляется модификатор Ловкости ("+formatSigned(dex)+"). Проверьте особые бонусы черт."),
    row("Скорость",value("Speed")+" фт.","Движение за ход по обычной местности. На сетке по 5 футов это "+Math.floor(value("Speed")/5)+" клеток."),
    row("Мастерство",formatSigned(prof),"На уровне "+ctx.level+" этот бонус добавляется к проверкам освоенных навыков, атакам освоенным оружием и спасброскам с владением."),
    row("Кости хитов",value("HitDiceCurrent")+"к"+die,"Во время короткого отдыха можно потратить кость и восстановить хиты. К броску добавьте Телосложение ("+formatSigned(ctx.conMod)+").")
  ].join("");
  getSection("lssQuickRollHpBtn").disabled=ctx.level===1;
}
function creationLoadout() {
  const root=getSection("lssLoadout");
  if(!root) return;
  const g=creationContext(), level=getLssFormLevel("quick"), cls=g.classGuide, bg=g.backgroundGuide;
  const old=Object.fromEntries([...root.querySelectorAll("select")].map(el=>[el.dataset.key,el.value]));
  const inventory=[], missing=[], spellMap=getLssRulesSpellsMap(),auto=grantedSpells(g,level);
  const spells=new Map();
  const book="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14M5 9l4 1m6 0 4-1M5 13l4 1m6 0 4-1";
  const bag="M9 5V2h6v3M5 20V9a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v11q-7 3-14 0ZM5 11h14M9 10v4m6-4v4M2 12v7h3m14 0h3v-7";
  const bow="M4 3q15 2 17 17L4 3ZM3 21 20 4m-6 0h6v6M3 17v4h4";
  function sigil(label,magic=false) {
    const path=magic?(/лечен/i.test(label)?"M9 3h6v6h6v6h-6v6H9v-6H3V9h6Z":/заговор/i.test(label)?gearIcons.accessory:book):
      /доспех/i.test(label)?gearIcons.body:/арбалет/i.test(label)?bow:/символ/i.test(label)?gearIcons.neck:/оружие/i.test(label)?gearIcons.main_hand:bag;
    return `<span class="kit-sigil">${sheetIcon(path)}</span>`;
  }
  function hint(name,text,compact=false) {
    return `<details class="kit-info${compact?" compact":""}"><summary aria-label="Подробнее · ${escapeHtml(name)}">${compact?"ⓘ":sigil(name,true)+"<b>"+escapeHtml(name)+"</b>"}</summary><div>${compact?"<b>"+escapeHtml(name)+"</b><br>":""}${ruleText(text,escapeHtml)}</div></details>`;
  }
  function pick(key,label,options,required=true) {
    const value=options.find(([k])=>k===old[key]);
    if(required&&!value) missing.push(label);
    const title=value ? value[1].replace(/^Заговор · /,"") : required?"Выбрать предмет":"Добавить";
    const caption=label.replace("Арбалет с болтами или простое оружие","Дальний бой или простое оружие").replace("Высший эльф · заговор волшебника 1","Высший эльф · заговор волшебника");
    return [value?.[0]||"",`<label class="kit-choice ${value?"filled":""}">${value?sigil(label,!required):'<span class="kit-sigil">+</span>'}<span><small>${escapeHtml(caption)}</small><b>${escapeHtml(title)}</b></span><select aria-label="${escapeHtml(label)}" data-key="${escapeHtml(key)}"><option value="">${required?"Выберите вариант":"Не выбрано"}</option>${options.map(([id,text])=>`<option value="${escapeHtml(id)}" ${id===value?.[0]?"selected":""}>${escapeHtml(text)}</option>`).join("")}</select></label>`];
  }
  const format=item=>item.name+(item.quantity>1?" × "+item.quantity:"");
  function gear(guide,kit) {
    if(!guide) return "";
    const title=escapeHtml(guide.label);
    if(!kit) return `<p><b>${title}</b> · внесите вручную в лист. ${escapeHtml(guide.equipment||"Комплект ещё не проверен.")}</p>`;
    if(!findLssCatalogItem("phb_shield")) {
      missing.push("дождитесь каталога PHB или выберите ручную сборку");
      return "<p>Для выбора вещей нужен каталог PHB.</p>";
    }
    const fixed=kit.fixed.map(creationItem);
    const add=items=>items.forEach(item=>{if(item.name)inventory.push({...item,source:guide.id})});
    add(fixed);
    const fields=[];
    function itemPick([label,...tokens],i) {
      const options=tokens.map(t=>[t,t.split("+").map(creationItem)]).filter(([,items])=>items.every(item=>item.name));
      const [choice,field]=pick(guide.id+"-"+i,label,options.map(([id,items])=>[id,id==="light_crossbow+crossbow_bolts"?"Арбалет + 20 болтов":items.map(format).join(" + ")]));
      const selected=options.find(([id])=>id===choice)?.[1]||[];
      const details=selected.map(item=>{
        const entry=findLssCatalogItem(item.catalog_id);
        return entry ? explainStartingItem(entry) : item.name;
      }).join(" • ");
      fields.push(`<div>${field}${choice&&!choice.startsWith("@Два") ? hint(selected.map(format).join(" + "),details,true):""}</div>`);
      if(choice==="@Два простых оружия ближнего боя") {
        for(const n of [1,2]) itemPick(["Оружие "+n,...rangerWeapons],"weapon"+n);
      } else if(choice) add(choice.split("+").map(creationItem));
    }
    kit.choices.forEach(itemPick);
    return `<h5>${title}</h5><div class="kit-fixed">${sheetIcon("M3 12l6 6L21 5")}<span>${escapeHtml(fixed.map(format).join(", "))}</span></div>${fields.length?`<div class="lss-pick-fields">${fields.join("")}</div>`:""}`;
  }
  const gearHtml=gear(cls,kits[cls?.id])+gear(bg,backgrounds[bg?.id]);
  const spellFields=[], hints=[];
  for(const [id,source] of auto) {
    if(spellMap[id]) spells.set(id,source);
    else hints.push(source+" · сверьте недостающее заклинание с книгой.");
  }
  const granted=[...spells].map(([id,source])=>hint(spellMap[id].ru_name+" · "+source,spellMap[id].summary||spellMap[id].school||source));
  const max=getSpellMaxLevelForClass(cls,level);
  const catalog=Object.values(spellMap).sort((a,b)=>a.level-b.level || a.ru_name.localeCompare(b.ru_name,"ru"));
  const spellChoices=[];
  function spellPicks(label,key,allowed,limit,tracked=true) {
    let picked=0;
    if(!allowed.length) return;
    for(let i=0;i<limit;i++){
      const options=allowed.filter(s=>!spells.has(s.id)).map(s=>[s.id,(s.level?"Ур. "+s.level:"Заговор")+" · "+s.ru_name]);
      const [id,html]=pick(key+"-"+i,label+" "+(i+1),options,false);
      if(id){spells.set(id,label);picked++;}
      const spell=spellMap[id];
      spellFields.push(`<div>${html}${spell ? hint(spell.ru_name,[spell.casting_time,spell.range,spell.duration,spell.summary].filter(Boolean).join(" · "),true):""}</div>`);
      if(!id && !Object.keys(old).some(k=>k.startsWith(key+"-")&&Number(k.slice(key.length+1))>i&&old[k])) break;
    }
    if(tracked) spellChoices.push({label,left:Math.min(limit-picked,allowed.filter(s=>!spells.has(s.id)).length)});
  }
  if(g.subraceGuide?.id==="vysshiy_elf") spellPicks("Высший эльф · заговор волшебника","elf",catalog.filter(s=>s.level===0&&s.classes?.includes("Волшебник")),1);
  if(max>0){
    const pool=catalog.filter(s=>spellMatchesClass(s,cls)&&s.level<=max);
    const cantripCount={cleric:3,druid:2,wizard:3,bard:2,sorcerer:4,warlock:2,artificer:2}[cls.id]||0;
    const count=cantripCount ? cantripCount+Number(level>=4)+Number(level>=10) : 0;
    if(count) spellPicks(cls.label+" · заговор",cls.id+"-zero",pool.filter(s=>!s.level),count);
    const mod=statMod(getCurrentFormStatValue("quick",cls.spellAbility));
    const limit={cleric:level+mod,druid:level+mod,paladin:Math.floor(level/2)+mod,ranger:Math.min(11,1+Math.ceil(level/2)),wizard:6+2*(level-1)}[cls.id];
    hints.push(cls.label+" · до "+max+" круга"+(count?" · заговоров до "+count:"")+(limit!=null?" · заклинаний до "+Math.max(1,limit):" · количество согласуйте с мастером"));
    spellPicks(cls.label+" · "+(["cleric","druid","paladin"].includes(cls.id)?"подготовка":"книга"),cls.id+"-spell",pool.filter(s=>s.level>0),Math.max(1,limit??pool.length),limit!=null);
  }
  const gold={background_soldat:10,background_mudrets:10,background_prisluzhnik:15}[bg?.id]||0;
  const active=spellFields.length||granted.length ? (root.dataset.pane||"magic") : "gear";
  root.innerHTML=`<div class="kit-switch">
    <button type="button" data-pane="magic">${sheetIcon(book)} Магия</button><button type="button" data-pane="gear">${sheetIcon(bag)} Вещи</button></div>
    <section class="kit-magic">
      <header>${sheetIcon(book)}<h4>Книга заклинаний</h4><small>${spells.size} в листе</small></header>
      ${granted.length?"<h5>Даны герою · вне лимита</h5><div class='kit-gifts'>"+granted.join("")+"</div>":""}
      ${hints.map(t=>"<p>"+escapeHtml(t)+"</p>").join("")}
      <div class="lss-pick-fields">${spellFields.join("")}</div>
      <p>${spellFields.length?"Нажмите на карточку, чтобы сменить заклинание. Новое место откроется после выбора.":"Для этого выбора нет доступного списка."}</p>
    </section>
    <section class="kit-gear">
      <header>${sheetIcon(bag)}<h4>Снаряжение</h4><small>${missing.length?"Осталось · "+missing.length:"Выбор сделан"}</small></header>
      ${gearHtml || "<p>Сначала выберите класс и предысторию.</p>"}
      ${gold?`<div class="kit-gold">${sheetIcon("M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0")} ${gold} зм · ${escapeHtml(bg.label)}</div>`:""}
      <p>Вещи отправятся в рюкзак. Проверьте владения перед экипировкой.</p>
    </section>`;
  const switchPane=pane=>{
    root.dataset.pane=pane;
    root.querySelectorAll("button[data-pane]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.pane===pane)));
  };
  switchPane(active);
  for(const button of root.querySelectorAll("button[data-pane]")) button.onclick=()=>switchPane(button.dataset.pane);
  root.onchange=e=>{const key=e.target.dataset.key;creationLoadout();[...root.querySelectorAll("select")].find(el=>el.dataset.key===key)?.focus({preventScroll:true})};
  return {inventory,missing,gold,spellChoices,spells:[...spells].map(([id,source])=>({spell:spellMap[id],source,prepared:cls?.id!=="wizard"||!spellMap[id].level||auto.has(id)}))};
}
function startKind(g) {
  if (g.start) return g.start.kind;
  if (g.raceGuide?.id === "race-223-custom-lineage") return "custom";
  if (g.raceGuide?.id === "race-81-human" && !g.subraceName) return "human";
  return "";
}

function readStart(g) {
  const panel = getSection("lssStart");
  const kind = startKind(g);
  if (!kind || panel?.dataset.kind !== kind || (kind==="human" && !getSection("lssVariant")?.checked)) return null;
  const a = getSection("lssStartA").value;
  const b = getSection("lssStartB").value;
  const feat = getLssFeatByValue(getSection("lssStartFeatChoice").value);
  return {kind, label:kind==="human"?"Альтернативный человек":"Своё происхождение",
    bonuses:kind==="custom" ? {[a]:2} : a===b ? {} : {[a]:1,[b]:1},
    trait:kind==="custom" ? getSection("lssStartTrait").value : "skill",
    feat_id:feat?.id || "", name:feat?.label || ""};
}

function startFeatList(start) {
  const list = safeParseJsonArray(getSection("lssQuickSelectedFeats")?.value,[]);
  if (start?.feat_id) list.unshift({feat_id:start.feat_id,name:start.name,source:"origin",level:1,source_key:"origin:"+start.kind+":feat"});
  return list;
}

function startRace(guide,start,subraceName) {
  if (!start && guide?.id==="race-81-human" && !subraceName) {
    return {...guide,abilityBonuses:Object.fromEntries(STAT_DEFS.map(({key})=>[key,1]))};
  }
  if (!start) return guide;
  return {...guide,id:guide.id+"-"+start.kind,label:start.label,abilityBonuses:start.bonuses,
    abilityBonusesRaw:"",sourceGrants:[],raw:{}};
}

function bindStart() {
  const root=getSection("lssStart");
  if (!root || root.dataset.bound) return;
  root.dataset.bound="1";
  function refresh() {
    const guides=getSelectedMechanicsGuides("quick");
    const kind=startKind(guides);
    if (kind!==root.dataset.kind) {
      root.dataset.kind=kind;
      root.hidden=!kind;
      const statOptions=getStatSelectOptionsHtml();
      root.innerHTML=kind ? `
        ${kind==="human"?'<label><input type="checkbox" id="lssVariant"> Альтернативный человек · с разрешения мастера</label>':"<b>Своё происхождение</b>"}
        <div class="lss-start-fields">
          <label>${kind==="human"?"+1 к первой":"+2 к характеристике"}<select id="lssStartA">${statOptions}</select></label>
          <label ${kind==="custom"?"hidden":""}>+1 ко второй<select id="lssStartB">${getStatSelectOptionsHtml("dex")}</select></label>
          <label ${kind==="human"?"hidden":""}>Особенность<select id="lssStartTrait"><option value="skill">Владение навыком</option><option value="darkvision">Тёмное зрение · 60 фт.</option></select></label>
          <label>Черта на 1-м уровне<select id="lssStartFeatChoice">${getFeatOptionsHtml()}</select></label>
        </div><div class="lss-start-note"></div>` : "";
    }
    const start=readStart(guides);
    if (kind) {
      root.querySelector(".lss-start-fields").hidden=!start;
      root.querySelector(".lss-start-note").innerHTML=start ?
        (!hasAbilityBonuses(start.bonuses)?"Выберите две разные характеристики. ":"")+
        (start.trait==="skill"?"Ещё один навык выберите на шаге «Навыки и бонусы». ":"")+
        "Проверьте требования и эффекты черты с мастером."+renderLssSelectedFeatPreview("lssStart") :
        "Обычный человек получает +1 ко всем характеристикам. Альтернативный вариант заменяет этот бонус.";
    }
    reconcileQuickSourceAbilityBonuses();
    refreshLssSourceBonusesPanel("quick");
    refreshCreationSkills();
    updateCreationStats();
  }
  root.addEventListener("change",refresh);
  for (const id of ["lssQuickCreateRace","lssQuickCreateSubrace"]) getSection(id).addEventListener("change",refresh);
  refresh();
}

function showRelatedSkills(scores) {
  const plan=refreshCreationSkills();
  const prof=getProficiencyBonusByLevel(getLssFormLevel("quick"));
  for (const {key,field,total} of scores) {
    const rows=Object.entries(SKILL_BASE_STATS).filter(([,stat])=>stat===key);
    const linked=field.closest(".lss-score").querySelector(".lss-linked");
    const count=rows.filter(([skill])=>plan?.sources.has(skill)).length;
    linked.querySelector("summary").textContent=rows.length ? "Навыки · "+rows.length+(count ? " · владение "+count : "") : "Нет связанных навыков";
    linked.querySelector("section").innerHTML=rows.map(([skill])=>{
      const labels=plan?.sources.get(skill);
      const bonus=statMod(total)+(labels?prof:0);
      return `<div><span>${renderSkillLabel(skill,escapeHtml,formatSigned(bonus))}</span><b>${formatSigned(bonus)}</b>
        ${labels?`<em>${escapeHtml([...labels].join(" · "))}</em>`:""}</div>`;
    }).join("");
  }
  const bonuses=getCurrentSourceAbilityBonuses("quick");
  const button=getSection("lssStatsOrigin");
  button.hidden=!hasAbilityBonuses(bonuses);
  button.disabled=!!LSS_STATE.quickAppliedAbilityBonusRecord;
  button.textContent=(button.disabled?"Учтено · ":"Применить · ")+formatStatBonusMap(bonuses);
}

function getCurrentSourceAbilityBonuses(mode = "quick") {
  const guides = getSelectedMechanicsGuides(mode);
  const lineage = mergeLineageAbilityBonusMaps(
    getGuideAbilityBonuses(guides.raceGuide),
    getGuideAbilityBonuses(guides.subraceGuide)
  );
  return mergeAbilityBonusMaps(
    lineage,
    getGuideAbilityBonuses(guides.backgroundGuide),
    getGuideAbilityBonuses(guides.subclassGuide)
  );
}

function getCurrentSourceAbilityBonusRecords(mode = "quick") {
  const guides = getSelectedMechanicsGuides(mode);
  return [
    ["race", guides.raceGuide],
    ["subrace", guides.subraceGuide],
    ["background", guides.backgroundGuide],
    ["subclass", guides.subclassGuide],
  ].map(([sourceType, guide]) => {
    const bonuses = normalizeAbilityBonusMap(getGuideAbilityBonuses(guide));
    if (!guide || !hasAbilityBonuses(bonuses)) return null;
    return {
      source_type: sourceType,
      source_id: guide.id || "",
      source_name: guide.label || sourceType,
      bonuses,
      source_key: `${sourceType}:${guide.id || normalizeGuideLookup(guide.label || "unknown")}:ability-bonus`,
      review_flags: normalizeArray(guide.reviewFlags || []),
    };
  }).filter(Boolean);
}

function getSourceBonusKey(mode = "quick") {
  const guides = getSelectedMechanicsGuides(mode);
  const bonuses = getCurrentSourceAbilityBonuses(mode);
  return [guides.raceName, guides.subraceName, guides.backgroundName, guides.subclassName, JSON.stringify(bonuses)].join("|");
}

const LSS_GRANT_TYPE_LABELS = {
  ability_bonus: "Характеристика",
  ability_bonus_choice: "Характеристика на выбор",
  skill_proficiency: "Навык",
  saving_throw_proficiency: "Спасбросок",
  armor_proficiency: "Броня",
  weapon_proficiency: "Оружие",
  tool_proficiency: "Инструмент",
  language: "Язык",
  hit_die: "Кость хитов",
  spellcasting: "Заклинания",
  size: "Размер",
  speed: "Скорость",
  movement: "Передвижение",
  background_feature: "Особенность",
  equipment_raw: "Снаряжение",
  class_feature: "Фича класса",
  subclass_feature: "Фича подкласса",
  spell_grant: "Заклинание",
  feat_rule: "Черта",
};

const LSS_DIRECT_MECHANICAL_GRANT_TYPES = new Set([
  "ability_bonus",
  "ability_bonus_choice",
  "skill_proficiency",
  "saving_throw_proficiency",
  "armor_proficiency",
  "weapon_proficiency",
  "tool_proficiency",
  "language",
  "hit_die",
  "spellcasting",
  "size",
  "speed",
  "movement",
  "background_feature",
  "equipment_raw",
  "class_feature",
  "subclass_feature",
  "spell_grant",
  "feat_rule",
]);

const LSS_LORE_ONLY_HINT_RE = /(сходство|идея владения|блестящ|заключение пугает|возраст|мировоззрение|характер|имена|рост|вес|внешн|обыча|культура|общество|описание|происхождени[ея])/i;
const LSS_MECHANICAL_TEXT_HINT_RE = /(увелич|\+\s*\d|скорост|летать|пол[её]т|плаван|лазань|т[её]мное зрение|видение|сопротив|владе|владение|урон|атака|заклин|сотвор|наклады|спасброс|преимуществ|помех|действие|бонусным действием|реакци|язык|навык|инструмент|доспех|оруж|размер|класс доспеха|кб|хит|исцел|состояни)/i;

function getGuideSourceGrants(guide) {
  if (!guide) return [];
  const raw = guide.raw || {};
  return normalizeArray([
    ...normalizeArray(guide.sourceGrants),
    ...normalizeArray(raw.source_grants),
    ...normalizeArray(raw.grants),
  ]);
}

function lssGrantLooksMechanical(grant) {
  if (!grant) return false;
  const type = String(grant.type || "").trim();
  if (LSS_DIRECT_MECHANICAL_GRANT_TYPES.has(type) && type !== "feature") return true;
  const name = String(grant.name || "").trim();
  const raw = String(grant.raw || grant.text || grant.text_preview || "").trim();
  const confidence = String(grant.confidence || "").toLowerCase();
  const kind = String(grant.kind || "").toLowerCase();
  if (type === "feature") {
    if (["age", "alignment", "personality", "lore", "description", "culture"].includes(kind)) return false;
    if (/^у вас, как/i.test(name)) return false;
    if (LSS_LORE_ONLY_HINT_RE.test(name) && !LSS_MECHANICAL_TEXT_HINT_RE.test(raw)) return false;
    return LSS_MECHANICAL_TEXT_HINT_RE.test(`${name} ${raw}`) || confidence === "structured";
  }
  return LSS_MECHANICAL_TEXT_HINT_RE.test(`${name} ${raw}`);
}

function lssGrantReviewHint(grant) {
  const flags = normalizeArray(grant?.review_flags || grant?.flags);
  const confidence = String(grant?.confidence || grant?.candidate_confidence || "");
  if (flags.length || /review|candidate|low/i.test(confidence)) return " ⚠";
  return "";
}

function formatLssGrantLabel(grant) {
  if (!grant) return "";
  const type = String(grant.type || "feature");
  const name = String(grant.name || grant.value || grant.raw || "").trim();
  const value = grant.value ?? grant.raw ?? "";
  if (type === "ability_bonus") {
    const stat = STAT_LABELS[grant.ability] || String(grant.ability || "Характеристика").toUpperCase();
    const bonus = Number(grant.value || 0);
    return `${stat} ${bonus >= 0 ? "+" : ""}${bonus}${lssGrantReviewHint(grant)}`;
  }
  if (type === "ability_bonus_choice") return `+${escapeHtml(String(grant.value || 1))} к характеристике на выбор${lssGrantReviewHint(grant)}`;
  if (type === "size") return `Размер: ${normalizeSize(value || "medium")}${lssGrantReviewHint(grant)}`;
  if (type === "speed") return `Скорость: ${grant.walk_ft || grant.value || value || "—"} фт.${lssGrantReviewHint(grant)}`;
  if (type === "movement") return `${name || "Передвижение"}${lssGrantReviewHint(grant)}`;
  if (type === "saving_throw_proficiency") return `Спасбросок: ${STAT_LABELS[grant.ability] || name || value}${lssGrantReviewHint(grant)}`;
  if (type === "skill_proficiency") return `Навык: ${SKILL_LABELS[normalizeSkillKeyFromAny(value || name)] || name || value}${lssGrantReviewHint(grant)}`;
  if (type === "armor_proficiency") return `Броня: ${name || value}${lssGrantReviewHint(grant)}`;
  if (type === "weapon_proficiency") return `Оружие: ${name || value}${lssGrantReviewHint(grant)}`;
  if (type === "tool_proficiency") return `Инструмент: ${name || value}${lssGrantReviewHint(grant)}`;
  if (type === "language") {
    const text = String(name || value || "").trim();
    const normalized = normalizeGuideLookup(text);
    if (!text || normalized === "языки" || normalized === "язык" || normalized.includes("выберите")) {
      return `Язык: требуется выбор${lssGrantReviewHint(grant)}`;
    }
    return `Язык: ${text}${lssGrantReviewHint(grant)}`;
  }
  if (type === "hit_die") return `Кость хитов: ${name === "Кость хитов" ? value : (value || name)}${lssGrantReviewHint(grant)}`;
  if (type === "spellcasting") return `Заклинания: ${STAT_LABELS[grant.ability] || grant.ability || name || "есть"}${lssGrantReviewHint(grant)}`;
  if (type === "background_feature") return `Особенность: ${name || "предыстории"}${lssGrantReviewHint(grant)}`;
  if (type === "equipment_raw") return `Снаряжение: ${String(value || name).slice(0, 80)}${String(value || name).length > 80 ? "…" : ""}${lssGrantReviewHint(grant)}`;
  if (type === "class_feature" || type === "subclass_feature") return `${name || LSS_GRANT_TYPE_LABELS[type]}${lssGrantReviewHint(grant)}`;
  if (type === "spell_grant") return `Заклинание: ${name || value}${lssGrantReviewHint(grant)}`;
  if (type === "feat_rule") return `${name || "Правило черты"}${lssGrantReviewHint(grant)}`;
  return `${name || LSS_GRANT_TYPE_LABELS[type] || type}${lssGrantReviewHint(grant)}`;
}

function getLssMechanicalGrants(guide, options = {}) {
  const limit = options.limit || 16;
  const includeReviewCandidates = Boolean(options.includeReviewCandidates);
  const grants = getGuideSourceGrants(guide)
    .filter((grant) => lssGrantLooksMechanical(grant))
    .filter((grant) => includeReviewCandidates || !/low_order_based_review/i.test(String(grant.candidate_confidence || "")) || grant.type === "ability_bonus");
  const seen = new Set();
  const list = [];
  grants.forEach((grant) => {
    const label = formatLssGrantLabel(grant);
    const key = normalizeGuideLookup(String(label).replace(/\s*⚠\s*$/g, ""));
    if (!label || seen.has(key)) return;
    seen.add(key);
    list.push({ ...grant, label });
  });
  return list.slice(0, limit);
}

function getLssReviewGrantCount(guide) {
  return getGuideSourceGrants(guide).filter((grant) => {
    const flags = normalizeArray(grant?.review_flags || grant?.flags);
    const confidence = String(grant?.confidence || grant?.candidate_confidence || "").toLowerCase();
    return flags.length || confidence.includes("review") || confidence.includes("candidate") || confidence.includes("low");
  }).length;
}

function renderLssGrantBadges(guide, empty = "механика не распознана", options = {}) {
  const list = getLssMechanicalGrants(guide, options);
  if (!list.length) {
    const reviewCount = getLssReviewGrantCount(guide);
    const suffix = reviewCount ? ` • ${reviewCount} спорн. в audit` : "";
    return `<span class="muted">${escapeHtml(empty + suffix)}</span>`;
  }
  return list.map((grant) => `<span class="meta-item" title="${escapeHtml(grant.raw || grant.text_preview || grant.name || "")}" style="white-space:normal; justify-content:flex-start; align-items:flex-start;">${escapeHtml(grant.label)}</span>`).join("");
}

function renderLssSourceGrantCard(title, guide, empty, options = {}) {
  const label = guide?.label || options.fallbackLabel || "—";
  const reviewCount = getLssReviewGrantCount(guide);
  const reviewBadge = reviewCount ? `<span class="muted" style="font-size:11px;">${reviewCount} review</span>` : "";
  return `
    <div class="meta-item" style="white-space:normal; display:block; padding:9px 10px; border-radius:13px;">
      <div style="display:flex; justify-content:space-between; gap:8px; align-items:center; margin-bottom:6px;"><strong>${escapeHtml(title)}:</strong><span class="muted" style="font-size:11px;">${escapeHtml(label)}</span>${reviewBadge}</div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">${renderLssGrantBadges(guide, empty, options)}</div>
    </div>
  `;
}

function renderLssSourceBonusesPanel(mode = "quick") {
  const guides = getSelectedMechanicsGuides(mode);
  const bonuses = getCurrentSourceAbilityBonuses(mode);
  const bonusText = hasAbilityBonuses(bonuses) ? formatStatBonusMap(bonuses) : "нет безопасных структурных бонусов";
  if(mode==="quick"){
    const applied=LSS_STATE.quickAppliedAbilityBonusRecord?.selection_key===getSourceBonusKey(mode);
    const groups=[guides.classGuide,guides.subclassGuide,guides.raceGuide,guides.subraceGuide,guides.backgroundGuide].filter(Boolean);
    return `<div id="lssQuickSourceBonuses">
      ${hasAbilityBonuses(bonuses)?`<div class="quick-bonus"><span>${applied?"✓ Учтено":"Бонусы к характеристикам"} · ${escapeHtml(bonusText)}</span>
      <button id="lssQuickApplySourceBonusesBtn" type="button" class="btn btn-secondary" ${applied?"hidden disabled":""}>Применить бонусы</button></div>`:""}
      <details class="lss-guide-fold"><summary>Владения и особенности по источникам</summary>
      ${groups.map(g=>`<p><b>${escapeHtml(g.label)}</b> · ${escapeHtml(getLssMechanicalGrants(g).filter(t=>!lssGrantReviewHint(t)&&!["skill_proficiency","equipment_raw","language","spell_grant"].includes(t.type)).map(t=>t.label).join(" • ")||"Уточните по описанию")}</p>`).join("")}</details>
    </div>`;
  }
  return `
    <div id="${mode === "edit" ? "lssEditSourceBonuses" : "lssQuickSourceBonuses"}" class="lss-source-bonus-panel" style="margin:10px 0 12px; padding:12px; border:1px solid rgba(117,203,198,.18); border-radius:16px; background:rgba(5,12,18,.34);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div style="font-weight:900; color:var(--gold, #d6b36a);">Что даёт выбор</div>
          <div class="muted" style="font-size:12px;">Здесь собраны бонусы из справочника. Проверьте варианты, которые требуют выбора.</div>
        </div>
        <div class="meta-item" style="white-space:normal; justify-content:flex-start;"><strong>Статы:</strong>&nbsp;${escapeHtml(bonusText)}</div>
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr)); gap:8px;">
        ${renderLssSourceGrantCard("Класс", guides.classGuide, "выбери класс")}
        ${renderLssSourceGrantCard("Подкласс", guides.subclassGuide, guides.subclassGuide ? "фичи подкласса пока только текстом" : "выбери подкласс или дождись уровня выбора", { fallbackLabel: getSubclassHint(guides.className, getLssFormLevel(mode)) })}
        ${renderLssSourceGrantCard("Раса", guides.raceGuide, "выбери расу")}
        ${renderLssSourceGrantCard("Подраса", guides.subraceGuide, guides.subraceGuide ? "для варианта нет безопасной механики" : "если у расы есть варианты — выбери")}
        ${renderLssSourceGrantCard("Предыстория", guides.backgroundGuide, "выбери предысторию")}
      </div>
      ${mode === "quick" ? `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-top:10px;"><button class="btn btn-secondary" type="button" id="lssQuickApplySourceBonusesBtn" ${hasAbilityBonuses(bonuses) ? "" : "disabled"}>＋ Применить бонусы к статам</button><span class="muted" style="font-size:12px;">Автоприменение выключено: сначала показываем источник, затем применяем по кнопке.</span></div>` : `<div class="muted" style="font-size:12px; margin-top:8px;">В редакторе источники показываются без автоприменения, чтобы не задвоить импортированные листы.</div>`}
    </div>
  `;
}

function originOverview(mode) {
  return `<div id="origin-${mode}" class="lss-origin">
    <div aria-live="polite"></div>
    <details><summary>Когда можно взять черту на 1-м уровне?</summary>
      <p><strong>Альтернативный человек · 2014</strong> С разрешения мастера заменяет +1 ко всем характеристикам на +1 к двум разным, владение одним навыком и одну черту.</p>
      <p><strong>Собственное происхождение · Таша</strong> Заменяет расу. Даёт +2 к одной характеристике, одну черту и выбор между тёмным зрением и владением навыком.</p>
      <p>Проверьте требования черты. Отдельные предыстории тоже дают конкретные черты, если мастер разрешил их источник.</p>
      <p>При создании выберите человека без подрасы или «Своё происхождение». Черта при повышении уровня выбирается отдельно.</p>
    </details>
  </div>`;
}

function refreshOriginOverview(mode) {
  const panel = getSection("origin-" + mode)?.firstElementChild;
  if (!panel) return;
  const {raceGuide, subraceGuide, backgroundGuide,start} = getSelectedMechanicsGuides(mode);
  const groups = [["Раса",raceGuide],["Вариант",subraceGuide],["Предыстория",backgroundGuide]];
  panel.innerHTML = groups.filter(([,g]) => g).map(([title,g]) => {
    if (start && g===raceGuide) {
      const lines=[formatStatBonusMap(start.bonuses), start.trait==="skill"?"Один навык на выбор":"Тёмное зрение · 60 фт.",start.name || "Выберите черту"];
      return `<article><small>Происхождение</small><h4>${escapeHtml(g.label)}</h4><ul>${lines.filter(Boolean).map(t=>`<li>${escapeHtml(t)}</li>`).join("")}</ul></article>`;
    }
    const all = getLssMechanicalGrants(g, {limit: Infinity});
    const grants = all.filter(item => !lssGrantReviewHint(item) &&
      /^(ability_bonus|ability_bonus_choice|size|speed|language|background_feature|(skill|tool|armor|weapon|saving_throw)_proficiency)$/.test(item.type));
    const rows = grants.map(item => `<li>${escapeHtml(item.label)}</li>`);
    return `<article><small>${title}</small><h4>${escapeHtml(g.label)}</h4>
      ${rows.length ? `<ul>${rows.slice(0,5).join("")}</ul>` : "Уточните особенности по источнику."}
      ${rows.length > 5 ? `<details><summary>Ещё ${rows.length-5}</summary><ul>${rows.slice(5).join("")}</ul></details>` : ""}
      ${grants.length < all.length || getLssReviewGrantCount(g) ? "<small>Показаны только распознанные бонусы. Остальное сверьте с книгой.</small>" : ""}
    </article>`;
  }).join("") || "Выберите расу и предысторию, чтобы увидеть особенности каждой.";
}

function refreshLssSourceBonusesPanel(mode = "quick") {
  refreshOriginOverview(mode);
  const id = mode === "edit" ? "lssEditSourceBonuses" : "lssQuickSourceBonuses";
  const panel = getSection(id);
  if (!panel) return;
  const temp = document.createElement("div");
  temp.innerHTML = renderLssSourceBonusesPanel(mode).trim();
  const next = temp.firstElementChild;
  if (next) panel.replaceWith(next);
  bindLssConstructorRuleButtons();
  refreshLssRulesProgressionPanel(mode);
}

function getLssFormLevel(mode = "quick") {
  const input = getSection(mode === "edit" ? "lssEdit_level" : "lssQuickCreateLevel");
  const fallback = unwrapValue(LSS_STATE.profile?.info?.level, 1);
  return Math.max(1, Math.min(20, toNumber(input?.value || fallback, 1)));
}

function getLssRuleSourcePath(key = "spells_preview") {
  const rules = getLssRules();
  const sources = rules?.sources || {};
  return sources?.[key] || "lss_constructor_rules.json";
}

function getLssRulesSpellsMap() {
  const map = getLssRulesMap("spells");
  return map && typeof map === "object" ? map : {};
}

function normalizeSpellLevelValue(value) {
  if (value === 0 || value === "0") return 0;
  const raw = String(value ?? "").toLowerCase().trim();
  if (!raw) return null;
  if (raw.includes("заговор") || raw.includes("cantrip") || raw.includes("фокус")) return 0;
  const n = toNumber(raw, null);
  return Number.isFinite(n) ? Math.max(0, Math.min(9, n)) : null;
}

function getSpellMaxLevelForClass(classGuide, level = 1) {
  if (!classGuide?.spellcasting) return -1;
  const lvl = Math.max(1, Math.min(20, toNumber(level, 1)));
  const type = String(classGuide.spellType || classGuide.raw?.spellcasting?.type || "").toLowerCase();
  const id = String(classGuide.id || classGuide.raw?.id || "").toLowerCase();

  if (id === "paladin" || id === "ranger" || type.includes("полузаклин") || type.includes("half")) {
    if (lvl < 2) return 0;
    if (lvl < 5) return 1;
    if (lvl < 9) return 2;
    if (lvl < 13) return 3;
    if (lvl < 17) return 4;
    return 5;
  }

  if (id === "artificer") {
    if (lvl < 5) return 1;
    if (lvl < 9) return 2;
    if (lvl < 13) return 3;
    if (lvl < 17) return 4;
    return 5;
  }

  if (id === "warlock" || type.includes("договор") || type.includes("pact")) {
    if (lvl < 3) return 1;
    if (lvl < 5) return 2;
    if (lvl < 7) return 3;
    if (lvl < 9) return 4;
    return 5;
  }

  return Math.max(1, Math.min(9, Math.ceil(lvl / 2)));
}

function spellMatchesClass(spell, classGuide) {
  if (!spell || !classGuide) return false;
  const classNames = [classGuide.id, classGuide.label, classGuide.raw?.ru_name, classGuide.raw?.en_name]
    .filter(Boolean)
    .map(normalizeGuideLookup);
  const classes = normalizeArray(spell.classes || spell.class_names || spell.raw?.classes || []);
  return classes.some((item) => classNames.includes(normalizeGuideLookup(item)));
}

function getLssKnownClassSpells(classGuide, level = 1, limit = 16) {
  if (!classGuide?.spellcasting) return [];
  const spellsMap = getLssRulesSpellsMap();
  const maxSpellLevel = getSpellMaxLevelForClass(classGuide, level);
  const links = Array.isArray(classGuide.raw?.spell_links) ? classGuide.raw.spell_links : [];
  const linked = links
    .map((link) => spellsMap?.[link.spell_id] || null)
    .filter(Boolean);

  let list = linked.length ? linked : Object.values(spellsMap).filter((spell) => spellMatchesClass(spell, classGuide));
  list = list.filter((spell) => {
    const spellLevel = normalizeSpellLevelValue(spell.level);
    if (spellLevel === null) return true;
    return spellLevel === 0 || spellLevel <= maxSpellLevel;
  });

  const seen = new Set();
  return list
    .filter((spell) => {
      const key = spell.id || spell.ru_name || spell.en_name;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const la = normalizeSpellLevelValue(a.level) ?? 99;
      const lb = normalizeSpellLevelValue(b.level) ?? 99;
      if (la !== lb) return la - lb;
      return String(a.ru_name || a.en_name || a.id || "").localeCompare(String(b.ru_name || b.en_name || b.id || ""), "ru");
    })
    .slice(0, limit);
}

function formatLssSpellLevel(value) {
  const lvl = normalizeSpellLevelValue(value);
  if (lvl === 0) return "заговор";
  if (lvl === null) return "?";
  return `${lvl} круг`;
}

function getFeatureTextList(row) {
  if (!row) return [];
  if (Array.isArray(row.features) && row.features.length) return row.features.map((item) => String(item || "").trim()).filter(Boolean);
  if (row.features_raw) return splitTextToBadges(row.features_raw, 8);
  return [];
}

function splitTextToBadges(value, limit = 8) {
  const raw = String(value || "").trim();
  if (!raw || raw === "—" || raw === "-") return [];
  return raw
    .split(/[,;•]+/)
    .map((item) => item.trim().replace(/[.]+$/, ""))
    .filter(Boolean)
    .slice(0, limit);
}

function renderLssMiniBadges(items = [], empty = "—", options = {}) {
  const list = normalizeArray(items).slice(0, options.limit || 10);
  if (!list.length) return `<span class="muted">${escapeHtml(empty)}</span>`;
  return list.map((item) => `<span class="meta-item" style="white-space:normal; justify-content:flex-start; align-items:flex-start;">${escapeHtml(String(item))}</span>`).join("");
}

function getClassFeaturesUpToLevel(classGuide, level = 1) {
  const progression = classGuide?.progressionByLevel || classGuide?.raw?.progression_by_level || {};
  const lvl = Math.max(1, Math.min(20, toNumber(level, 1)));
  const rows = [];
  for (let i = 1; i <= lvl; i += 1) {
    const row = progression[String(i)] || progression[i];
    const features = getFeatureTextList(row);
    if (features.length) rows.push({ level: i, features, row });
  }
  return rows;
}

function getCurrentClassLevelFeatures(classGuide, level = 1) {
  const progression = classGuide?.progressionByLevel || classGuide?.raw?.progression_by_level || {};
  const row = progression[String(Math.max(1, Math.min(20, toNumber(level, 1))))];
  return getFeatureTextList(row);
}

function getNextClassLevelFeatures(classGuide, level = 1) {
  const nextLevel = Math.min(20, Math.max(1, toNumber(level, 1)) + 1);
  if (nextLevel === Math.max(1, toNumber(level, 1))) return [];
  const progression = classGuide?.progressionByLevel || classGuide?.raw?.progression_by_level || {};
  return getFeatureTextList(progression[String(nextLevel)]);
}

function getSubclassFeaturesUpToLevel(subclassGuide, level = 1) {
  const featuresByLevel = subclassGuide?.featuresByLevel || subclassGuide?.raw?.features_by_level || {};
  const lvl = Math.max(1, Math.min(20, toNumber(level, 1)));
  const rows = [];
  Object.entries(featuresByLevel || {}).forEach(([levelKey, features]) => {
    const featureLevel = toNumber(levelKey, null);
    if (!Number.isFinite(featureLevel) || featureLevel > lvl) return;
    const list = Array.isArray(features)
      ? features.map((feat) => feat?.name || feat?.text_preview || feat?.id || feat).filter(Boolean).slice(0, 8)
      : splitTextToBadges(features, 8);
    if (list.length) rows.push({ level: featureLevel, features: list });
  });
  return rows.sort((a, b) => a.level - b.level);
}

function formatLssProgressionRows(rows = [], empty = "пока нет структурных данных") {
  if (!rows.length) return `<div class="muted" style="font-size:12px;">${escapeHtml(empty)}</div>`;
  return rows.slice(-6).map((row) => `
    <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;">
      <strong>${escapeHtml(String(row.level))} ур.:</strong>
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${renderLssMiniBadges(row.features, "—", { limit: 8 })}</div>
    </div>
  `).join("");
}

function renderLssRulesProgressionPanel(mode = "quick") {
  const guides = getSelectedMechanicsGuides(mode);
  const level = getLssFormLevel(mode);
  const classRows = getClassFeaturesUpToLevel(guides.classGuide, level);
  const currentFeatures = getCurrentClassLevelFeatures(guides.classGuide, level);
  const nextFeatures = getNextClassLevelFeatures(guides.classGuide, level);
  const subclassRows = getSubclassFeaturesUpToLevel(guides.subclassGuide, level);
  const backgroundSkills = guides.backgroundGuide?.skills?.map((skill) => SKILL_LABELS[skill] || skill) || [];
  const backgroundFeature = guides.backgroundGuide?.feature && guides.backgroundGuide.feature !== "—" ? guides.backgroundGuide.feature : "черта/особенность предыстории в Бестиарии";
  const spells = getLssKnownClassSpells(guides.classGuide, level, 14);
  const maxSpellLevel = getSpellMaxLevelForClass(guides.classGuide, level);
  const spellSource = getLssRuleSourcePath("spells_preview");
  const classSpellLinks = toNumber(guides.classGuide?.spellRefCount, guides.classGuide?.raw?.spell_links?.length || 0);

  const spellBlock = guides.classGuide?.spellcasting
    ? `
      <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;">
        <strong>База:</strong> ${escapeHtml(STAT_LABELS[guides.classGuide.spellAbility] || guides.classGuide.spellAbility || "—")} • максимум сейчас: ${maxSpellLevel <= 0 ? "заговоры/особое" : escapeHtml(`${maxSpellLevel} круг`)}
        <div class="muted" style="font-size:12px; margin-top:4px;">Доступно по списку класса: ${escapeHtml(String(classSpellLinks))} ссылок. Показаны заговоры и круги до текущего уровня.</div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:7px;">
          ${spells.length ? spells.map((spell) => `<span class="meta-item" style="white-space:normal;">${escapeHtml(spell.ru_name || spell.en_name || spell.id)} <span class="muted">${escapeHtml(formatLssSpellLevel(spell.level))}</span></span>`).join("") : `<span class="muted">список заклинаний пока не найден в rules.spells/class.spell_links</span>`}
        </div>
      </div>
    `
    : `<div class="muted" style="font-size:12px;">У выбранного класса нет базового заклинательства. Заклинания могут появиться от подкласса, расы, предметов или фитов позже.</div>`;

  return `
    <div id="${mode === "edit" ? "lssEditProgressionPanel" : "lssQuickProgressionPanel"}" class="lss-progression-panel" style="margin:10px 0 12px; padding:12px; border:1px solid rgba(199,162,91,.20); border-radius:16px; background:linear-gradient(135deg, rgba(6,17,25,.68), rgba(9,23,31,.40));">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
        <div>
          <div style="font-weight:900; color:var(--gold,#d6b36a);">Уровень, источники и заклинания</div>
          <div class="muted" style="font-size:12px;">Смотрит на класс/уровень/расу/подрасу/предысторию и показывает, что уже должно быть на листе.</div>
        </div>
        <div class="meta-item"><strong>${escapeHtml(String(level))}</strong>&nbsp;уровень</div>
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px;">
        <div style="display:grid; gap:7px; align-content:start;">
          <div style="font-weight:900;">Класс по уровням</div>
          <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Текущий уровень:</strong><div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${renderLssMiniBadges(currentFeatures, "на этом уровне в JSON нет отдельной строки")}</div></div>
          <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Следующий уровень:</strong><div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${renderLssMiniBadges(nextFeatures, "дальше данных нет или 20 уровень")}</div></div>
          <details>
            <summary class="muted" style="cursor:pointer; font-size:12px;">Показать полученное до текущего уровня</summary>
            <div style="display:grid; gap:7px; margin-top:7px;">${formatLssProgressionRows(classRows)}</div>
          </details>
        </div>
        <div style="display:grid; gap:7px; align-content:start;">
          <div style="font-weight:900;">Источники персонажа</div>
          <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Подкласс:</strong> ${escapeHtml(guides.subclassGuide?.label || getSubclassHint(guides.className, level))}<div style="display:grid; gap:6px; margin-top:7px;">${formatLssProgressionRows(subclassRows, "выбери подкласс или дождись уровня выбора")}</div></div>
          ${renderLssSourceGrantCard("Раса", guides.raceGuide, "выбери расу", { limit: 8 })}
          ${renderLssSourceGrantCard("Подраса", guides.subraceGuide, guides.subraceGuide ? "нет безопасной механики" : "не выбрана", { limit: 8 })}
          <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Предыстория:</strong> ${escapeHtml(guides.backgroundGuide?.label || "—")} • ${escapeHtml(backgroundFeature)}<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${renderLssGrantBadges(guides.backgroundGuide, backgroundSkills.length ? "" : "навыки/фичи не распознаны", { limit: 8 })}</div></div>
        </div>
        <div style="display:grid; gap:7px; align-content:start;">
          <div style="font-weight:900;">Заклинания</div>
          ${spellBlock}
        </div>
      </div>
    </div>
  `;
}

function refreshLssRulesProgressionPanel(mode = "quick") {
  const id = mode === "edit" ? "lssEditProgressionPanel" : "lssQuickProgressionPanel";
  const panel = getSection(id);
  if (!panel) return;
  const temp = document.createElement("div");
  temp.innerHTML = renderLssRulesProgressionPanel(mode).trim();
  const next = temp.firstElementChild;
  if (next) panel.replaceWith(next);
}

function getProgressionRowForLevel(classGuide, level) {
  const lvl = String(clampNumber(level, 1, 20, 1));
  return classGuide?.progressionByLevel?.[lvl] || classGuide?.raw?.progression_by_level?.[lvl] || null;
}

function getProgressionFeatureText(row) {
  if (!row || typeof row !== "object") return "";
  return String(row["Умения"] || row.features_raw || row.features || row.abilities || "");
}

function rowHasAsiOpportunity(row) {
  const text = normalizeGuideLookup(getProgressionFeatureText(row));
  return Boolean(text && (text.includes("увеличение характеристик") || text.includes("повышение характеристик") || text.includes("ability score improvement")));
}

function getAsiMilestoneLevels(classGuide) {
  const rows = classGuide?.progressionByLevel || classGuide?.raw?.progression_by_level || {};
  const levels = Object.entries(rows || {})
    .filter(([, row]) => rowHasAsiOpportunity(row))
    .map(([level]) => toNumber(level, null))
    .filter((level) => Number.isFinite(level))
    .sort((a, b) => a - b);
  if (levels.length) return levels;
  return [4, 8, 12, 16, 19];
}

function getCurrentAsiContext(mode = "quick") {
  const isEdit = mode === "edit";
  const ctx = getFormSelectionContext(mode);
  const fallbackLevel = unwrapValue(LSS_STATE.profile?.info?.level, 1);
  const levelValue = getSection(isEdit ? "lssEdit_level" : "lssQuickCreateLevel")?.value || fallbackLevel;
  const level = clampNumber(levelValue, 1, 20, 1);
  const className = ctx.className || unwrapValue(LSS_STATE.profile?.info?.charClass, "");
  const classGuide = getLssClassGuide(className);
  const currentRow = getProgressionRowForLevel(classGuide, level);
  const milestones = getAsiMilestoneLevels(classGuide);
  const available = rowHasAsiOpportunity(currentRow);
  const nextLevel = milestones.find((lvl) => lvl > level) || null;
  return { className, level, classGuide, currentRow, milestones, available, nextLevel };
}

function getStatSelectOptionsHtml(selected = "") {
  return STAT_DEFS.map(({ key, label }) => `<option value="${escapeHtml(key)}" ${key === selected ? "selected" : ""}>${escapeHtml(label)}</option>`).join("");
}

function formatFeatAbilityIncreases(feat) {
  const parts = [];
  (feat?.abilityIncreases || []).forEach((inc) => {
    const amount = toNumber(inc.amount, 0);
    const abilities = normalizeArray(inc.abilities).map((key) => STAT_LABELS[key] || key).join(" / ");
    if (amount && abilities) parts.push(`${abilities} +${amount}`);
    else if (inc.text) parts.push(String(inc.text));
  });
  return parts.join("; ");
}

function getFeatOptionsHtml(selected = "") {
  const feats = getLssFeatList();
  if (!feats.length) return `<option value="">Черты не загружены</option>`;
  const chosen = normalizeGuideLookup(selected);
  return [
    `<option value="">Выбери черту</option>`,
    ...feats.map((feat) => {
      const meta = formatFeatAbilityIncreases(feat) || (feat.requirements?.length ? `треб.: ${feat.requirements.join(", ")}` : feat.sourceCode || "");
      const label = meta ? `${feat.label} — ${meta}` : feat.label;
      const isSelected = chosen && [feat.id, feat.label, feat.enName].some((candidate) => normalizeGuideLookup(candidate) === chosen);
      return `<option value="${escapeHtml(feat.id)}" ${isSelected ? "selected" : ""}>${escapeHtml(label)}</option>`;
    }),
  ].join("");
}

function renderLssSelectedFeatPreview(prefix = "lssQuick") {
  const featId = getSection(`${prefix}FeatChoice`)?.value || "";
  const feat = getLssFeatByValue(featId);
  if (!feat) return `<div id="${prefix}FeatPreview" class="muted" style="font-size:12px; margin-top:6px;">Выбери черту — здесь появится краткое “что даёт”.</div>`;
  const requirements = normalizeArray(feat.requirements).join(", ") || "без явных требований в данных";
  const ability = formatFeatAbilityIncreases(feat);
  const rawRules = normalizeArray(feat.shortRules || feat.short_rules || feat.rules || feat.raw?.short_rules).slice(0, 4);
  const grants = normalizeArray(feat.sourceGrants || feat.raw?.source_grants)
    .filter(lssGrantLooksMechanical)
    .map(formatLssGrantLabel)
    .filter(Boolean)
    .filter((label, index, array) => array.findIndex((other) => normalizeGuideLookup(other) === normalizeGuideLookup(label)) === index)
    .slice(0, 7);
  const effects=[...new Set((rawRules.length?rawRules:[ability,...grants]).filter(Boolean))];
  return `<div id="${prefix}FeatPreview" class="feat-recap">
    <h4>${escapeHtml(feat.label)}</h4><p>${feat.requirements?.length?"Требования · "+escapeHtml(requirements):"Требования не указаны в справочнике"}</p>
    <ul>${effects.map(line=>`<li>${ruleText(String(line),escapeHtml)}</li>`).join("")||"<li>Уточните действие черты у мастера.</li>"}</ul>
    <small>${prefix==="lssStart"?"Войдёт в лист как стартовая черта.":"Для записи подтвердите выбор ниже."} Эффекты сверяйте с мастером.</small>
  </div>`;
}

function refreshLssSelectedFeatPreview(prefix = "lssQuick") {
  const preview = getSection(`${prefix}FeatPreview`);
  if (!preview) return;
  const temp = document.createElement("div");
  temp.innerHTML = renderLssSelectedFeatPreview(prefix).trim();
  const next = temp.firstElementChild;
  if (next) preview.replaceWith(next);
}

function renderExistingAsiFeatSummary(profile = LSS_STATE.profile) {
  const asi = Array.isArray(profile?.ability_improvements) ? profile.ability_improvements : [];
  const feats = Array.isArray(profile?.feats) ? profile.feats : [];
  if (!asi.length && !feats.length) return `<span class="muted">ещё не применялись</span>`;
  const badges = [
    ...asi.map((item) => {
      const bonuses = item.bonuses ? formatStatBonusMap(item.bonuses) : "ASI";
      return `ур. ${item.level || "?"}: ${bonuses}`;
    }),
    ...feats.map((item) => `черта: ${item.name || item.label || item.feat_id || "—"}`),
  ];
  return renderLssMiniBadges(badges, "—", { limit: 8 });
}

function renderLssAsiFeatPanel(mode = "quick") {
  const id = mode === "edit" ? "lssEditAsiFeatPanel" : "lssQuickAsiFeatPanel";
  const ctx = getCurrentAsiContext(mode);
  const loadedFeats = getLssFeatList().length;
  const prefix = mode === "edit" ? "lssEdit" : "lssQuick";
  const selectedFeatValue = getSection(`${prefix}FeatChoice`)?.value || "";
  const classLabel = ctx.classGuide?.label || ctx.className || "класс не выбран";
  const milestonesText = ctx.milestones.length ? ctx.milestones.map((lvl) => lvl === ctx.level ? `ур. ${lvl} сейчас` : `ур. ${lvl}`).join(" • ") : "не найдено в прогрессии";
  const status = ctx.available
    ? `На ${ctx.level} уровне есть Увеличение характеристик / Черта.`
    : (ctx.nextLevel ? `Следующее окно ASI/черты: ${ctx.nextLevel} уровень.` : "Для текущего уровня окно ASI/черты не найдено.");
  if(mode==="quick"&&!ctx.available) return `<div id="${id}" class="quick-next">
    ${ctx.nextLevel?"Повышение характеристик или черта · уровень "+ctx.nextLevel:""}
    <input id="lssQuickAppliedAsiRecords" type="hidden" value="[]"><input id="lssQuickSelectedFeats" type="hidden" value="[]">
  </div>`;
  return `
    <div id="${id}" class="lss-asi-feat-panel" style="margin:10px 0 12px; padding:12px; border:1px solid rgba(199,162,91,.22); border-radius:16px; background:linear-gradient(135deg, rgba(13,27,35,.68), rgba(5,12,18,.36));">
      ${mode==="quick" ? `<h4>Уровень ${ctx.level} · ${escapeHtml(classLabel)}</h4><p>Выберите одно улучшение. Черта даёт особое умение вместо обычного повышения характеристик.</p>
        <div class="upgrade-options">${[["asi-two","+2","Одной характеристике"],["asi-split","+1 и +1","Двум характеристикам"],["feat","Черта","Выбрать умение"]].map(([key,title,desc])=>`<button type="button" data-upgrade="${key}"><b>${title}</b>${desc}</button>`).join("")}</div>` : `
      <div class="flex-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div style="font-weight:900; color:var(--gold,#d6b36a);">Повышение характеристик или черта</div>
          <div class="muted" style="font-size:12px;">${escapeHtml(classLabel)} • ${escapeHtml(status)}</div>
        </div>
        <div class="trader-meta" style="gap:6px; justify-content:flex-end;">
          <span class="meta-item">${escapeHtml(getLssFeatsStatusLabel())}</span>
          <span class="meta-item">окон: ${escapeHtml(String(ctx.milestones.length))}</span>
        </div>
      </div>
      <div class="profile-grid" style="gap:8px; grid-template-columns:repeat(auto-fit,minmax(190px,1fr));">
        <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Уровни:</strong><div style="margin-top:5px;">${escapeHtml(milestonesText)}</div></div>
        <div class="meta-item" style="white-space:normal; display:block; padding:8px 10px; border-radius:12px;"><strong>Уже применено:</strong><div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:5px;">${renderExistingAsiFeatSummary(mode === "edit" ? LSS_STATE.profile : null)}</div></div>
      </div>
      `}
      <div class="profile-grid" style="gap:8px; margin-top:10px; grid-template-columns:repeat(auto-fit,minmax(180px,1fr));">
        <div class="filter-group"><label>Выбор</label><select id="${prefix}AsiChoice"><option value="asi-two">+2 к одной характеристике</option><option value="asi-split">+1/+1 к двум характеристикам</option><option value="feat">Взять черту</option></select></div>
        <div class="filter-group"><label>Характеристика 1</label><select id="${prefix}AsiStat1">${getStatSelectOptionsHtml("str")}</select></div>
        <div class="filter-group"><label>Характеристика 2</label><select id="${prefix}AsiStat2">${getStatSelectOptionsHtml("dex")}</select></div>
        <div class="filter-group" style="min-width:220px;"><label>Черта</label><select id="${prefix}FeatChoice" ${loadedFeats ? "" : "disabled"}>${getFeatOptionsHtml(selectedFeatValue)}</select></div>
      </div>
      ${renderLssSelectedFeatPreview(prefix)}
      <input id="${prefix}AppliedAsiRecords" type="hidden" value="${escapeHtml(JSON.stringify(mode === "edit" ? (LSS_STATE.profile?.ability_improvements || []) : []))}">
      <input id="${prefix}SelectedFeats" type="hidden" value="${escapeHtml(JSON.stringify(mode === "edit" ? (LSS_STATE.profile?.feats || []) : []))}">
      <div class="modal-actions" style="margin-top:10px; gap:8px; flex-wrap:wrap;">
        <button class="btn btn-secondary" type="button" id="${prefix}ApplyAsiFeatBtn" ${ctx.available || mode === "edit" ? "" : "disabled"}>Применить выбор</button>
        <span class="muted" style="font-size:12px;">${mode === "quick" ? "Запишется в создаваемый лист." : "В редакторе применяет сразу и сохраняет источник в листе."}</span>
      </div>
    </div>
  `;
}

function refreshLssAsiFeatPanel(mode = "quick") {
  if (mode === "quick") refreshCreationSkills();
  const id = mode === "edit" ? "lssEditAsiFeatPanel" : "lssQuickAsiFeatPanel";
  const panel = getSection(id);
  if (!panel) return;
  const temp = document.createElement("div");
  temp.innerHTML = renderLssAsiFeatPanel(mode).trim();
  if (mode === "quick") {
    for (const input of panel.querySelectorAll("input[type=hidden]")) {
      const replacement = temp.querySelector("#"+input.id);
      if (replacement) replacement.value = input.value;
    }
  }
  const next = temp.firstElementChild;
  if (next) panel.replaceWith(next);
  if(mode==="quick"&&next){
    const ctx=getCurrentAsiContext(mode);
    const ids=["lssQuickAppliedAsiRecords","lssQuickSelectedFeats"];
    const inputs=ids.map(id=>getSection(id));
    const picked=inputs.flatMap(input=>safeParseJsonArray(input.value,[])).find(r=>r.class_id===ctx.classGuide?.id && Number(r.level)===ctx.level);
    if(picked){
      const label=picked.name||formatStatBonusMap(picked.bonuses);
      next.replaceChildren(...inputs);
      const note=document.createElement("p");
      note.textContent="✓ Уровень "+ctx.level+" · "+label;
      const undo=document.createElement("button");
      undo.type="button";undo.className="btn btn-secondary";undo.textContent="Изменить выбор";
      undo.onclick=()=>{
        for(const [key,n] of Object.entries(picked.bonuses||{})) setCurrentFormStatValue("quick",key,getCurrentFormStatValue("quick",key)-Number(n));
        for(const input of inputs) input.value=JSON.stringify(safeParseJsonArray(input.value,[]).filter(r=>r.source_key!==picked.source_key));
        applyQuickDexDefaults();
        refreshLssAsiFeatPanel("quick");
      };
      next.append(note,undo);
    }
  }
  const feat=getSection("lssQuickFeatChoice");
  if(mode==="quick"&&feat&&!feat.dataset.featPreviewBound){
    feat.dataset.featPreviewBound="1";
    feat.addEventListener("change",()=>refreshLssSelectedFeatPreview("lssQuick"));
  }
  bindLssConstructorRuleButtons();
}

function getCurrentFormStatValue(mode, statKey) {
  const id = mode === "edit" ? `lssEdit_stat_${statKey}` : `lssQuickCreateStat_${statKey}`;
  return clampNumber(getSection(id)?.value, 1, 30, 10);
}

function setCurrentFormStatValue(mode, statKey, value) {
  const id = mode === "edit" ? `lssEdit_stat_${statKey}` : `lssQuickCreateStat_${statKey}`;
  const input = getSection(id);
  if (input) input.value = String(clampNumber(value, 1, 30, 10));
}

function pushJsonHiddenArray(id, item, duplicateKey = "source_key") {
  const input = getSection(id);
  if (!input) return [];
  const list = safeParseJsonArray(input.value, []);
  const key = item?.[duplicateKey];
  if (key && list.some((old) => old?.[duplicateKey] === key)) return list;
  list.push(item);
  input.value = JSON.stringify(list);
  return list;
}

function applyAsiFeatToForm(mode = "quick") {
  const prefix = mode === "edit" ? "lssEdit" : "lssQuick";
  const ctx = getCurrentAsiContext(mode);
  const choice = getSection(`${prefix}AsiChoice`)?.value || "asi-two";
  const stat1 = getSection(`${prefix}AsiStat1`)?.value || "str";
  const stat2 = getSection(`${prefix}AsiStat2`)?.value || "dex";
  const sourceKey = `${ctx.classGuide?.id || ctx.className || "class"}:level-${ctx.level}:asi-feat`;

  if(mode==="quick"){
    const used=quickUpgrades();
    if(!ctx.available||used.some(r=>r.class_id===ctx.classGuide?.id&&Number(r.level)===ctx.level)){
      showToast("На этом уровне нет свободного улучшения");return;
    }
    if(choice==="asi-split"&&stat1===stat2){showToast("Выберите две разные характеристики");return;}
    if(choice==="feat"&&getSelectedMechanicsGuides("quick").start?.feat_id===getSection("lssQuickFeatChoice")?.value){
      showToast("Эта черта уже выбрана при старте");return;
    }
  }
  if (choice === "feat") {
    const feat = getLssFeatByValue(getSection(`${prefix}FeatChoice`)?.value || "");
    if (!feat) {
      showToast("Выбери черту из списка");
      return;
    }
    const record = { feat_id: feat.id, name: feat.label, source: "class_level", class_id: ctx.classGuide?.id || "", level: ctx.level, source_key: `${sourceKey}:${feat.id}` };
    const list = pushJsonHiddenArray(`${prefix}SelectedFeats`, record, "source_key");
    if (mode === "edit" && LSS_STATE.profile) {
      LSS_STATE.profile.feats = list;
      const featureText = `Черта (${ctx.classGuide?.label || "класс"} ${ctx.level}): ${feat.label}`;
      const existing = safeText(getSection("lssEdit_features")?.value, "");
      if (getSection("lssEdit_features") && !existing.includes(featureText)) getSection("lssEdit_features").value = [existing, featureText].filter(Boolean).join("\n");
      applyEditFormLive(`Черта применена: ${feat.label}`);
    } else {
      showToast(`Черта выбрана: ${feat.label}`);
    }
    refreshLssAsiFeatPanel(mode);
    return;
  }

  const bonuses = {};
  if (choice === "asi-split") {
    bonuses[stat1] = (bonuses[stat1] || 0) + 1;
    bonuses[stat2] = (bonuses[stat2] || 0) + 1;
  } else {
    bonuses[stat1] = 2;
  }

  Object.entries(bonuses).forEach(([statKey, bonus]) => {
    setCurrentFormStatValue(mode, statKey, getCurrentFormStatValue(mode, statKey) + bonus);
  });
  const record = { source: "class_level", class_id: ctx.classGuide?.id || "", class_name: ctx.classGuide?.label || ctx.className || "", level: ctx.level, type: choice, bonuses, source_key: `${sourceKey}:${choice}:${Object.entries(bonuses).map(([k, v]) => `${k}${v}`).join("-")}` };
  const list = pushJsonHiddenArray(`${prefix}AppliedAsiRecords`, record, "source_key");
  if (mode === "edit" && LSS_STATE.profile) {
    LSS_STATE.profile.ability_improvements = list;
    applyEditFormLive(`ASI применено: ${formatStatBonusMap(bonuses)}`);
  } else {
    applyQuickDexDefaults();
    showToast(`ASI применено: ${formatStatBonusMap(bonuses)}`);
  }
  refreshLssAsiFeatPanel(mode);
}

function reconcileQuickSourceAbilityBonuses() {
  const previous = LSS_STATE.quickAppliedAbilityBonusRecord;
  if (!previous) return;
  const currentSelectionKey = getSourceBonusKey("quick");
  if (previous.selection_key === currentSelectionKey) return;
  Object.entries(normalizeAbilityBonusMap(previous.bonuses || {})).forEach(([statKey, bonus]) => {
    const input = getSection(`lssQuickCreateStat_${statKey}`);
    if (!input || !bonus) return;
    input.value = String(Math.max(1, Math.min(30, toNumber(input.value, 10) - Number(bonus))));
  });
  LSS_STATE.quickAppliedAbilityBonusRecord = null;
  LSS_STATE.quickAppliedAbilityBonusKey = "";
  applyQuickDexDefaults();
}

function applyQuickSourceAbilityBonuses() {
  reconcileQuickSourceAbilityBonuses();
  const bonuses = getCurrentSourceAbilityBonuses("quick");
  if (!hasAbilityBonuses(bonuses)) {
    showToast("Для выбранных источников нет безопасных бонусов к статам");
    return;
  }
  const key = getSourceBonusKey("quick");
  if (LSS_STATE.quickAppliedAbilityBonusRecord?.selection_key === key) {
    showToast("Эти бонусы уже применены и привязаны к источникам");
    return;
  }
  STAT_DEFS.forEach(({ key: statKey }) => {
    const input = getSection(`lssQuickCreateStat_${statKey}`);
    const bonus = Number(bonuses[statKey] || 0);
    if (!input || !bonus) return;
    input.value = String(Math.max(1, Math.min(30, toNumber(input.value, 10) + bonus)));
  });
  const records = getCurrentSourceAbilityBonusRecords("quick");
  LSS_STATE.quickAppliedAbilityBonusRecord = {
    source_type: "constructor_lineage",
    selection_key: key,
    source_keys: records.map((record) => record.source_key),
    sources: records,
    bonuses,
    applied_at: new Date().toISOString(),
  };
  LSS_STATE.quickAppliedAbilityBonusKey = key;
  refreshLssSourceBonusesPanel("quick");
  applyQuickDexDefaults();
  showToast(`Бонусы применены и привязаны к источникам: ${formatStatBonusMap(bonuses)}`);
}

function renderLssMechanicsSources(profile) {
  if (!profile) return "";
  const info = profile.info || {};
  const classGuide = getLssClassGuide(unwrapValue(info.charClass, ""));
  const raceGuide = getLssRaceGuide(unwrapValue(info.race, ""));
  const bgGuide = getLssBackgroundGuide(unwrapValue(info.background, ""));
  const subclassGuide = getLssSubclassGuide(unwrapValue(info.charClass, ""), unwrapValue(info.charSubclass, ""));
  const subraceGuide = getLssSubraceGuide(unwrapValue(info.race, ""), unwrapValue(info.subrace, ""));

  const rows = [
    classGuide ? { label: "Класс", body: `${classGuide.label} • d${classGuide.hitDie} • спасы ${formatStatList(classGuide.saves)}`, source: getLssSourceLabel(classGuide.source) } : { label: "Класс", body: "не распознан", source: "—" },
    subclassGuide ? { label: "Подкласс", body: subclassGuide.label, source: getLssSourceLabel(subclassGuide.source) } : { label: "Подкласс", body: getSubclassHint(unwrapValue(info.charClass, ""), unwrapValue(info.level, 1)), source: "LSS rules" },
    raceGuide ? { label: "Раса", body: `${raceGuide.label} • ${raceGuide.size} • ${raceGuide.speed} фт. • ${raceGuide.abilityBonusesRaw || formatStatBonusMap(getGuideAbilityBonuses(raceGuide))}`, source: getLssSourceLabel(raceGuide.source) } : { label: "Раса", body: "не распознана", source: "—" },
    subraceGuide ? { label: "Подраса", body: `${subraceGuide.label}${subraceGuide.abilityBonusesRaw ? ` • ${subraceGuide.abilityBonusesRaw}` : (subraceGuide.note ? ` • ${subraceGuide.note}` : "")}`, source: getLssSourceLabel(subraceGuide.source) } : { label: "Подраса", body: "можно выбрать позже", source: "LSS rules" },
    bgGuide ? { label: "Предыстория", body: `${bgGuide.label} • навыки: ${formatSkillList(bgGuide.skills)}`, source: getLssSourceLabel(bgGuide.source) } : { label: "Предыстория", body: "не распознана", source: "—" },
  ];

  return `
    <div class="lss-mechanics-sources" style="margin:10px 0 12px 0; padding:10px 12px; border:1px solid rgba(117,203,198,.16); border-radius:14px; background:rgba(5,12,18,.30);">
      <div style="display:flex; justify-content:space-between; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:8px;">
        <div style="font-weight:900; color:var(--gold, #d6b36a);">Источники механики</div>
        <div class="muted" style="font-size:12px;">${escapeHtml(getLssRulesStatusLabel())}; полный текст живёт в Бестиарии</div>
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:8px;">
        ${rows.map((row) => `<div class="meta-item" style="white-space:normal; justify-content:flex-start; align-items:flex-start;"><strong>${escapeHtml(row.label)}:</strong>&nbsp;${escapeHtml(row.body)} <span class="muted" style="font-size:.72rem;">• ${escapeHtml(row.source)}</span></div>`).join("")}
      </div>
    </div>
  `;
}

function renderLssClassGuidanceCard(className, options = {}) {
  const guide = getLssClassGuide(className);
  const mode = options.mode || "quick";
  const id = mode === "edit" ? "lssEditClassGuide" : "lssQuickClassGuide";
  const level = options.level ?? getSection("lssQuickCreateLevel")?.value ?? getSection("lssEdit_level")?.value ?? 1;

  if (!guide) {
    return `
      <div class="lss-constructor-guide" id="${id}" style="margin:10px 0; padding:11px 12px; border:1px solid rgba(199,162,91,.24); border-radius:14px; background:rgba(5,12,18,.48);">
        <div style="font-weight:900; color:var(--gold, #d6b36a); margin-bottom:4px;">🧭 Проводник создания</div>
        <div class="muted" style="font-size:.86rem; line-height:1.35;">Выбери класс из подсказки — LSS покажет кость хитов, важные характеристики, спасброски, владения, магию и когда откроется подкласс.</div>
      </div>
    `;
  }

  const subclassHint = getSubclassHint(guide.label, level);
  const magicLine = guide.spellcasting
    ? `${guide.spellType || "заклинания"}; база — ${STAT_LABELS[guide.spellAbility] || guide.spellAbility}`
    : "без базового заклинательства";

  return `
    <div class="lss-constructor-guide" id="${id}" style="margin:10px 0; padding:12px; border:1px solid rgba(199,162,91,.32); border-radius:14px; background:linear-gradient(135deg, rgba(7,18,27,.86), rgba(14,29,38,.58)); box-shadow:0 10px 24px rgba(0,0,0,.16);">
      <div style="display:flex; justify-content:space-between; gap:10px; align-items:flex-start; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div style="font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted, #9fb0b8);">Проводник класса</div>
          <div style="font-weight:900; color:var(--gold, #d6b36a); font-size:1.02rem; line-height:1.1;">${escapeHtml(guide.label)}</div>
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
          <span class="meta-item">d${escapeHtml(String(guide.hitDie))}</span>
          <span class="meta-item">${guide.spellcasting ? "магия" : "без магии"}</span>
        </div>
      </div>

      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
        <span class="meta-item" style="white-space:normal;"><strong>Важны:</strong> ${escapeHtml(formatStatList(guide.primaryStats))}</span>
        <span class="meta-item" style="white-space:normal;"><strong>Спасы:</strong> ${escapeHtml(formatStatList(guide.saves))}</span>
        <span class="meta-item" style="white-space:normal;"><strong>Подкласс:</strong> ${escapeHtml(subclassHint)}</span>
      </div>

      <div style="display:flex; gap:6px; flex-wrap:wrap; font-size:.84rem; line-height:1.25; color:var(--text, #e8eef2);">
        <span class="meta-item" style="white-space:normal;"><strong>Роль:</strong> ${escapeHtml(guide.role)}</span>
        <span class="meta-item" style="white-space:normal;"><strong>Магия:</strong> ${escapeHtml(magicLine)}</span>
      </div>
      <div class="muted" style="margin-top:7px; font-size:.78rem; line-height:1.28;">💡 ${escapeHtml(guide.beginnerTip)}</div>
    </div>
  `;
}

function getExpectedLevelOneHp(guide, conScore = 10) {
  if (!guide) return 10;
  return Math.max(1, toNumber(guide.hitDie, 8) + statMod(toNumber(conScore, 10)));
}

const LSS_HIT_DIE_OPTIONS = ["d4", "d6", "d8", "d10", "d12"];

const LSS_HP_MODE_OPTIONS = [
  { value: "manual", label: "Вручную" },
  { value: "average", label: "Среднее по правилам" },
  { value: "roll", label: "Броском" },
];

const LSS_STATS_METHOD_OPTIONS = [
  { value: "manual", label: "Вручную" },
  { value: "standard-array", label: "Стандартный набор" },
  { value: "point-buy", label: "Покупка очков 27" },
  { value: "roll-4d6", label: "Броски 4к6 без меньшей" },
];

const LSS_STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];
const LSS_POINT_BUY_STARTER_ARRAY = [15, 14, 13, 12, 10, 8];

const LSS_MULTICLASS_RULES = {
  barbarian: { label: "Варвар", all: [{ stat: "str", min: 13 }] },
  bard: { label: "Бард", all: [{ stat: "cha", min: 13 }] },
  cleric: { label: "Жрец", all: [{ stat: "wis", min: 13 }] },
  druid: { label: "Друид", all: [{ stat: "wis", min: 13 }] },
  fighter: { label: "Воин", any: [{ stat: "str", min: 13 }, { stat: "dex", min: 13 }] },
  monk: { label: "Монах", all: [{ stat: "dex", min: 13 }, { stat: "wis", min: 13 }] },
  paladin: { label: "Паладин", all: [{ stat: "str", min: 13 }, { stat: "cha", min: 13 }] },
  ranger: { label: "Следопыт", all: [{ stat: "dex", min: 13 }, { stat: "wis", min: 13 }] },
  rogue: { label: "Плут", all: [{ stat: "dex", min: 13 }] },
  sorcerer: { label: "Чародей", all: [{ stat: "cha", min: 13 }] },
  warlock: { label: "Колдун", all: [{ stat: "cha", min: 13 }] },
  wizard: { label: "Волшебник", all: [{ stat: "int", min: 13 }] },
  artificer: { label: "Изобретатель", all: [{ stat: "int", min: 13 }] },
};

function normalizeHitDie(value, fallback = "d8") {
  const raw = String(unwrapValue(value, fallback) || fallback).trim().toLowerCase();
  const match = raw.match(/d?\s*(4|6|8|10|12)/);
  if (!match) return fallback;
  return `d${match[1]}`;
}

function normalizeHpMode(value, fallback = "manual") {
  const raw = String(unwrapValue(value, fallback) || fallback).trim().toLowerCase();
  return LSS_HP_MODE_OPTIONS.some((item) => item.value === raw) ? raw : fallback;
}

function normalizeStatsMethod(value, fallback = "manual") {
  const raw = String(unwrapValue(value, fallback) || fallback).trim().toLowerCase();
  return LSS_STATS_METHOD_OPTIONS.some((item) => item.value === raw) ? raw : fallback;
}

function getHitDieOptionsHtml(selected = "d8") {
  const current = normalizeHitDie(selected, "d8");
  return LSS_HIT_DIE_OPTIONS.map((die) => `<option value="${die}" ${die === current ? "selected" : ""}>${die}</option>`).join("");
}

function getHpModeOptionsHtml(selected = "manual") {
  const current = normalizeHpMode(selected, "manual");
  return LSS_HP_MODE_OPTIONS.map((item) => `<option value="${item.value}" ${item.value === current ? "selected" : ""}>${escapeHtml(item.label)}</option>`).join("");
}

function getStatsMethodOptionsHtml(selected = "manual") {
  const current = normalizeStatsMethod(selected, "manual");
  return LSS_STATS_METHOD_OPTIONS.map((item) => `<option value="${item.value}" ${item.value === current ? "selected" : ""}>${escapeHtml(item.label)}</option>`).join("");
}

function getHitDieValue(profile) {
  const explicit = unwrapValue(profile?.vitality?.["hit-die"], "");
  if (explicit) return normalizeHitDie(explicit, "d8");
  const guide = getLssClassGuide(unwrapValue(profile?.info?.charClass, ""));
  return guide ? `d${guide.hitDie}` : "d8";
}

function getHpModeValue(profile) {
  return normalizeHpMode(unwrapValue(profile?.vitality?.["hp-mode"], "manual"), "manual");
}

function getHitDieAverage(dieSize) {
  const n = toNumber(dieSize, 8);
  const fixed = { 4: 3, 6: 4, 8: 5, 10: 6, 12: 7 };
  return fixed[n] || Math.floor(n / 2) + 1;
}

function getAverageHpForLevel(hitDie, level, conMod = 0) {
  const dieSize = toNumber(String(hitDie || "d8").replace("d", ""), 8);
  const lvl = Math.max(1, Math.min(20, toNumber(level, 1)));
  const first = Math.max(1, dieSize + conMod);
  const perLevel = Math.max(1, getHitDieAverage(dieSize) + conMod);
  return Math.max(1, first + Math.max(0, lvl - 1) * perLevel);
}

function rollDieSize(dieSize) {
  return Math.floor(Math.random() * Math.max(1, toNumber(dieSize, 8))) + 1;
}

function rollStat4d6DropLowest() {
  const rolls = Array.from({ length: 4 }, () => rollDieSize(6)).sort((a, b) => b - a);
  return rolls.slice(0, 3).reduce((sum, n) => sum + n, 0);
}

function getHpFormulaPreview(profile) {
  const level = Math.max(1, toNumber(unwrapValue(profile?.info?.level, 1), 1));
  const conMod = getStatModifier(profile, "con");
  const hitDie = getHitDieValue(profile);
  const dieSize = toNumber(hitDie.replace("d", ""), 8);
  const expectedFirst = Math.max(1, dieSize + conMod);
  const averageHp = getAverageHpForLevel(hitDie, level, conMod);
  const maxHp = toNumber(unwrapValue(profile?.vitality?.["hp-max"], 0), 0);
  const mode = getHpModeValue(profile);
  const modeLabel = LSS_HP_MODE_OPTIONS.find((item) => item.value === mode)?.label || "Вручную";
  return {
    hitDie,
    level,
    conMod,
    expectedFirst,
    averageHp,
    maxHp,
    mode,
    modeLabel,
    text: level > 1
      ? `1 ур.: ${hitDie} + Тел ${formatSigned(conMod)}; дальше среднее ${getHitDieAverage(dieSize)} + Тел за уровень ≈ ${averageHp} HP`
      : `${hitDie} + Тел ${formatSigned(conMod)} на 1 уровне ≈ ${expectedFirst} HP`,
  };
}

function getStatMethodValue(profile) {
  return normalizeStatsMethod(unwrapValue(profile?.info?.statsMethod, "manual"), "manual");
}

function getSuggestedStatsForClass(className, method = "standard-array") {
  const guide = getLssClassGuide(className);
  const values = normalizeStatsMethod(method, "standard-array") === "point-buy"
    ? [...LSS_POINT_BUY_STARTER_ARRAY]
    : [...LSS_STANDARD_ARRAY];
  const priority = [...(guide?.primaryStats || []), ...STAT_DEFS.map((item) => item.key)]
    .filter((key, index, arr) => arr.indexOf(key) === index);
  const result = {};
  priority.forEach((key, index) => {
    result[key] = values[index] ?? 10;
  });
  STAT_DEFS.forEach(({ key }) => {
    if (!result[key]) result[key] = 10;
  });
  return result;
}

function getRolledStats() {
  const result = {};
  STAT_DEFS.forEach(({ key }) => {
    result[key] = rollStat4d6DropLowest();
  });
  return result;
}

function formatMulticlassRequirement(req) {
  const statKey = req.stat || req.ability;
  return `${STAT_LABELS[statKey] || String(statKey).toUpperCase()} ${req.min}+`;
}

function getLssMulticlassRule(classId) {
  const id = getLssClassGuide(classId)?.id || classId;
  const rulesMap = getLssRules()?.rules?.multiclass_requirements || {};
  const fromRules = rulesMap[id];
  if (fromRules?.rules) {
    const mapped = fromRules.rules.map((req) => ({ stat: req.ability || req.stat, min: req.min }));
    const label = getLssClassGuide(id)?.label || LSS_MULTICLASS_RULES[id]?.label || id;
    return fromRules.mode === "any" ? { label, any: mapped } : { label, all: mapped };
  }
  return LSS_MULTICLASS_RULES[id] || LSS_MULTICLASS_RULES[classId];
}

function getMulticlassRuleText(classId) {
  const rule = getLssMulticlassRule(classId);
  if (!rule) return "выбери класс, чтобы увидеть требования мультикласса";
  if (Array.isArray(rule.any)) return rule.any.map(formatMulticlassRequirement).join(" или ");
  return (rule.all || []).map(formatMulticlassRequirement).join(" и ");
}

function evaluateMulticlassRule(profile, classId) {
  const rule = getLssMulticlassRule(classId);
  if (!rule) return { ok: false, text: "нет правила" };
  const check = (req) => getStatScore(profile, req.stat || req.ability) >= req.min;
  const ok = Array.isArray(rule.any) ? rule.any.some(check) : (rule.all || []).every(check);
  return { ok, text: getMulticlassRuleText(classId) };
}

function getAcFormulaPreview(profile) {
  const dexMod = getStatModifier(profile, "dex");
  const ac = toNumber(unwrapValue(profile?.vitality?.ac, 10), 10);
  return {
    ac,
    dexMod,
    text: `Сейчас КБ хранится итогом: ${ac}. Формулу брони подключим позже: база/броня + щит + Ловкость + бонусы.`,
  };
}

function applyClassGuideToProfile(profile, options = {}) {
  const guide = getLssClassGuide(unwrapValue(profile?.info?.charClass, ""));
  if (!profile || !guide) return profile;

  profile.vitality = profile.vitality || {};
  profile.spellsInfo = profile.spellsInfo || {};
  profile.saves = profile.saves || {};

  profile.__lssClassGuide = {
    id: guide.id,
    label: guide.label,
    appliedAt: new Date().toISOString(),
  };

  profile.vitality["hit-die"] = preserveValueNode(profile.vitality["hit-die"], `d${guide.hitDie}`);
  guide.saves.forEach((key) => {
    profile.saves[key] = { ...(profile.saves[key] || {}), name: key, isProf: true, source: profile.saves[key]?.source || "class" };
  });

  if (guide.spellcasting && guide.spellAbility) {
    profile.spellsInfo.base = {
      ...(profile.spellsInfo.base || {}),
      name: "base",
      value: STAT_LABELS[guide.spellAbility] || guide.spellAbility,
      code: guide.spellAbility,
    };
  } else if (!guide.spellcasting && !unwrapValue(profile.spellsInfo?.base, "")) {
    profile.spellsInfo.base = { ...(profile.spellsInfo.base || {}), name: "base", value: "", code: "" };
  }

  const classLine = [
    `${guide.label}: d${guide.hitDie} кость хитов`,
    `важные характеристики: ${formatStatList(guide.primaryStats)}`,
    `спасброски: ${formatStatList(guide.saves)}`,
    guide.spellcasting ? `заклинания: ${guide.spellType}; база — ${STAT_LABELS[guide.spellAbility] || guide.spellAbility}` : "заклинания: нет базового заклинательства",
  ].join("; ");

  if (!String(profile.prof || "").trim()) {
    profile.prof = `Класс: ${classLine}. Броня: ${guide.armor}. Оружие: ${guide.weapons}.`;
  }

  if (!String(profile.attacks || "").trim()) {
    profile.attacks = `Стартовые черты класса: ${(guide.level1 || []).join(", ") || "уточнить по подклассу/уровню"}.`;
  }

  return profile;
}

function applySubclassGuideToProfile(profile, options = {}) {
  const className = unwrapValue(profile?.info?.charClass, "");
  const subclassName = unwrapValue(profile?.info?.charSubclass, "");
  const guide = getLssClassGuide(className);
  const subclass = getLssSubclassGuide(className, subclassName);
  if (!profile || !guide) return profile;

  profile.__lssMechanics = profile.__lssMechanics || {};
  profile.__lssMechanics.subclass = {
    id: subclass?.id || "",
    label: subclass?.label || String(subclassName || ""),
    class_id: guide.id,
    class_label: guide.label,
    unlock_level: getSubclassUnlockLevel(guide.id),
    source: subclass?.source || "manual_or_pending",
    note: subclass?.sourceGroup || subclass?.note || "",
  };

  return profile;
}

function applyRaceGuideToProfile(profile, options = {}) {
  const guide = getLssRaceGuide(unwrapValue(profile?.info?.race, ""));
  if (!profile || !guide) return profile;

  profile.info = profile.info || {};
  profile.vitality = profile.vitality || {};
  profile.__lssRaceGuide = {
    id: guide.id,
    label: guide.label,
    appliedAt: new Date().toISOString(),
  };

  const currentSize = String(unwrapValue(profile.info.size, "") || "").trim();
  if (!currentSize || (options.source!=="quick-create" && currentSize.toLowerCase() === "medium")) {
    setLssValue(profile, "info.size", guide.size, "size");
  }

  const currentSpeed = toNumber(unwrapValue(profile.vitality.speed, 0), 0);
  if (!currentSpeed || currentSpeed === 30) {
    profile.vitality.speed = preserveValueNode(profile.vitality.speed, guide.speed);
  }

  profile.__lssMechanics = profile.__lssMechanics || {};
  profile.__lssMechanics.race = {
    id: guide.id,
    label: guide.label,
    abilityBonuses: guide.abilityBonuses || {},
    traits: guide.traits || [],
    languages: guide.languages || "",
  };

  return profile;
}

function applySubraceGuideToProfile(profile, options = {}) {
  const raceName = unwrapValue(profile?.info?.race, "");
  const subraceName = unwrapValue(profile?.info?.subrace, "");
  const raceGuide = getLssRaceGuide(raceName);
  const subrace = getLssSubraceGuide(raceName, subraceName);
  if (!profile || !raceGuide) return profile;

  profile.__lssMechanics = profile.__lssMechanics || {};
  profile.__lssMechanics.subrace = {
    id: subrace?.id || "",
    label: subrace?.label || String(subraceName || ""),
    race_id: raceGuide.id,
    race_label: raceGuide.label,
    source: subrace?.source || "manual_or_pending",
    note: subrace?.note || "",
  };

  return profile;
}

function creationSkillPlan(guides, level, feats, choices) {
  const sources = new Map(), groups = [], review = new Set();
  const all = Object.keys(SKILL_LABELS);
  const number = {один:1, одним:1, два:2, три:3, четыре:4};
  function grant(key, label) {
    if (!all.includes(key)) return;
    if (!sources.has(key)) sources.set(key, new Set());
    sources.get(key).add(label);
  }
  function group(id,label,count,options) {
    if (count && options.length >= count) groups.push({id,label,count,options});
    else review.add(label);
  }
  const cls = guides.classGuide;
  const text = cls?.raw?.proficiencies?.skills_text || "";
  const match = text.match(/^Выберите (два|три|четыре) (?:любых|навыка из следующих:\s*(.+))/i);
  if (match) {
    const options = match[2] ? match[2].replace(/\.$/,"").split(",").map(normalizeSkillKeyFromAny) : all;
    if (options.some(key=>!all.includes(key))) review.add(cls.label);
    group("class:"+cls.id,cls.label,number[match[1].toLowerCase()],options.filter(key=>all.includes(key)));
  } else if (cls) review.add(cls.label);
  if (guides.start?.trait==="skill") group("start:"+guides.start.kind,guides.start.label,1,all);
  const sub = cls && level >= getSubclassUnlockLevel(cls.id) ? guides.subclassGuide : null;
  const entries = [cls,sub,guides.raceGuide,guides.subraceGuide,guides.backgroundGuide,...feats.map(f=>getLssFeatByValue(f.feat_id||f.name))];
  for (const guide of entries.filter(Boolean)) {
    const label = guide.label;
    if (guide === guides.backgroundGuide) for (const key of guide.skills || []) grant(key,label);
    const descriptions = new Set(guide.shortRules || []);
    for (const g of getGuideSourceGrants(guide)) {
      if (Number(g.level || g.min_level || 1)>level) continue;
      if (lssGrantReviewHint(g)) {
        if (g.type==="skill_proficiency" || /навык/i.test(g.raw)) review.add(label);
        continue;
      }
      if (g.type==="skill_proficiency") {
        const key = normalizeSkillKeyFromAny(g.value || g.name);
        if (all.includes(key)) grant(key,label);
        else review.add(label);
      } else if (g.type==="feature" && g.raw) descriptions.add(g.raw);
    }
    if (guide === sub) for (const f of getLssSubclassProgressionFeatures(sub,level)) descriptions.add(f.raw);
    for (const line of descriptions) {
      const t = String(line).trim().replace(/\.$/,"");
      if (!/навык/i.test(t)) continue;
      const fixed = t.match(/^Вы (?:владеете навыком|получаете владение навыком) ([а-яё ]+)$/i);
      const key = fixed && normalizeSkillKeyFromAny(fixed[1]);
      if (all.includes(key)) grant(key,label);
      else if (/^Вы получаете владение одним навыком на ваш выбор$/i.test(t)) group("any:"+guide.id,label,1,all);
      else review.add(label);
    }
  }
  for (const g of groups) {
    g.selected = [...new Set(choices[g.id] || [])].filter(key=>g.options.includes(key) && !sources.has(key)).slice(0,g.count);
    for (const key of g.selected) grant(key,g.label);
  }
  return {groups, sources, review};
}

function refreshCreationSkills() {
  const root = getSection("lssSkillPlan");
  if (!root) return;

  const level = getLssFormLevel("quick");
  const guides = getSelectedMechanicsGuides("quick");
  const plan = creationSkillPlan(guides,level,startFeatList(guides.start).filter(f=>f.source !== "class_level" || (f.class_id===guides.classGuide?.id && f.level<=level)),root.choices || {});
  root.choices = Object.fromEntries(plan.groups.map(g=>[g.id,g.selected]));
  const mod = key => formatSigned(statMod(getCurrentFormStatValue("quick",SKILL_BASE_STATS[key]))+getProficiencyBonusByLevel(level));
  const selected=new Set(plan.groups.flatMap(g=>g.selected));
  const owned=[...plan.sources].filter(([key])=>!selected.has(key));

  root.innerHTML = `<div class="skill-choices">
    ${plan.groups.map((g,i)=>`<fieldset><legend>${escapeHtml(g.label)} <span>${g.selected.length} из ${g.count}</span></legend>
      <div>${g.options.map(key=>{
        const active=g.selected.includes(key);
        const taken=!active&&plan.sources.has(key);
        return `<div class="skill-pair"><span>${renderSkillLabel(key,escapeHtml,mod(key))}<small>${taken?"Уже есть":STAT_LABELS[SKILL_BASE_STATS[key]]}</small></span>
          <button type="button" data-group="${i}" data-skill="${key}" aria-label="${active?"Снять":"Выбрать"} · ${SKILL_LABELS[key]}" aria-pressed="${active}" ${taken||(!active&&g.selected.length>=g.count)?"disabled":""}>${active?"✓":taken?"—":""} <b>${mod(key)}</b></button></div>`;
      }).join("")}</div></fieldset>`).join("")}
    </div>
    ${owned.length?`<aside><h4>Уже получено</h4><div class="lss-known">${owned.map(([key,labels])=>`<div><span>${renderSkillLabel(key,escapeHtml,mod(key))}<small>${escapeHtml([...labels].join(" · "))}</small></span><b>${mod(key)}</b></div>`).join("")}</div></aside>`:""}
    <details class="skill-help"><summary>Что дают эти навыки?</summary>${[...new Set(plan.groups.flatMap(g=>g.options))].map(key=>`<p><b>${SKILL_LABELS[key]}</b> · ${escapeHtml(findRule(key)?.[3]||"")}</p>`).join("")}</details>
    ${plan.review.size ? `<small>Проверьте дополнительные условия в описании • ${escapeHtml([...plan.review].join(", "))}</small>` : ""}
    ${!owned.length && !plan.groups.length ? "Выберите класс или предысторию для подсказок." : ""}`;
  root.onclick = e=>{
    const button = e.target.closest("button[data-skill]");
    if (!button || button.disabled) return;
    const g = plan.groups[button.dataset.group], key = button.dataset.skill;
    root.choices[g.id] = g.selected.includes(key) ? g.selected.filter(k=>k!==key) : [...g.selected,key];
    refreshCreationSkills();
    root.querySelector(`[data-group="${button.dataset.group}"][data-skill="${key}"]`)?.focus({preventScroll:true});
  };
  return plan;
}

function applyBackgroundGuideToProfile(profile, options = {}) {
  const guide = getLssBackgroundGuide(unwrapValue(profile?.info?.background, ""));
  if (!profile || !guide) return profile;

  profile.skills = profile.skills || {};
  profile.__lssBackgroundGuide = {
    id: guide.id,
    label: guide.label,
    appliedAt: new Date().toISOString(),
  };

  (guide.skills || []).forEach((skillKey) => {
    if (!Object.hasOwn(SKILL_BASE_STATS, skillKey)) return;
    const baseStat = SKILL_BASE_STATS[skillKey];
    profile.skills[skillKey] = {
      ...(profile.skills[skillKey] || {}),
      baseStat,
      name: skillKey,
      isProf: Math.max(1,profile.skills[skillKey]?.isProf || 0),
      source: profile.skills[skillKey]?.source || "background",
    };
  });

  profile.__lssMechanics = profile.__lssMechanics || {};
  profile.__lssMechanics.background = {
    id: guide.id,
    label: guide.label,
    skills: guide.skills || [],
    tools: guide.tools || "",
    languages: guide.languages || "",
    feature: guide.feature || "",
  };

  return profile;
}

function getSkillBaseStat(skillKey, profile = null) {
  return getNested(profile, `skills.${skillKey}.baseStat`, SKILL_BASE_STATS[skillKey] || "int");
}

function setSkillRank(skillKey, rank) {
  if (!Object.hasOwn(SKILL_BASE_STATS, skillKey) || ![0, 1, 2].includes(rank)) return;
  updateLssProfile(profile => {
    profile.skills ??= {};
    const prev = profile.skills[skillKey] || {};
    profile.skills[skillKey] = {
      ...prev, baseStat: prev.baseStat || getSkillBaseStat(skillKey, profile),
      isProf: rank, source: prev.source || "manual",
    };
  });
}

function rollSheetSkill(button) {
  const panel = button.closest(".lss-skill-panel");
  const key = button.dataset.skillRoll;
  const mode = panel.querySelector("select[name=rollMode]");
  const dice = [rollDieSize(20)];
  if (mode.value !== "normal") dice.push(rollDieSize(20));
  const kept = mode.value === "low" ? Math.min(...dice) : Math.max(...dice);
  const bonus = getSkillModifier(LSS_STATE.profile, key);
  const formula = dice.length === 2 ? `(${dice.join(", ")}) → ${kept}` : String(kept);
  const result = `${SKILL_LABELS[key]} · ${mode.selectedOptions[0].textContent} · ${formula} ${formatSigned(bonus)} = ${kept + bonus}`;
  const row = button.closest(".lss-skill-choice");
  panel.querySelector(".lss-check-result")?.remove();
  const line = document.createElement("small");
  line.className = "lss-check-result";
  line.setAttribute("role", "status");
  line.textContent = result;
  row.append(line);
}

function getSkillsByStat(profile, statKey) {
  const skills = profile?.skills || {};
  const merged = { ...skills };

  Object.entries(SKILL_BASE_STATS).forEach(([skillKey, baseStat]) => {
    if (String(baseStat || "") !== String(statKey || "")) return;
    if (!merged[skillKey] || typeof merged[skillKey] !== "object") {
      merged[skillKey] = { baseStat, isProf: 0 };
    } else if (!merged[skillKey].baseStat) {
      merged[skillKey] = { ...merged[skillKey], baseStat };
    }
  });

  return Object.entries(merged)
    .filter(([, skill]) => String(skill?.baseStat || "") === statKey)
    .sort((a, b) => {
      const aLabel = SKILL_LABELS[a[0]] || capitalizeRu(a[0]);
      const bLabel = SKILL_LABELS[b[0]] || capitalizeRu(b[0]);
      return aLabel.localeCompare(bLabel, "ru");
    });
}

// ------------------------------------------------------------
// ⚔️ SPELLCASTING / WEAPONS
// ------------------------------------------------------------
function getSpellcastingAbilityCode(profile) {
  const code = String(getNested(profile, "spellsInfo.base.code", "int") || "int")
    .trim()
    .toLowerCase();
  return ["str", "dex", "con", "int", "wis", "cha"].includes(code)
    ? code
    : "int";
}



function getSpellSlots(profile) {
  const spells = profile?.spells || {};
  return Object.keys(spells)
    .filter((key) => key.startsWith("slots-"))
    .map((key) => {
      const level = key.replace("slots-", "");
      const entry = spells[key] || {};
      return {
        level,
        total: toNumber(entry.value, 0),
        filled: toNumber(entry.filled, 0),
      };
    })
    .filter((slot) => slot.total > 0 || slot.filled > 0)
    .sort((a, b) => Number(a.level) - Number(b.level));
}

function getPreparedSpellIds(profile) {
  return Array.isArray(profile?.spellsMeta?.prepared)
    ? profile.spellsMeta.prepared
    : Array.isArray(profile?.spells?.prepared)
      ? profile.spells.prepared
      : Array.isArray(profile?.preparedSpellIds)
        ? profile.preparedSpellIds
        : [];
}

function getBookSpellIds(profile) {
  return Array.isArray(profile?.spellsMeta?.book)
    ? profile.spellsMeta.book
    : Array.isArray(profile?.spells?.book)
      ? profile.spells.book
      : Array.isArray(profile?.spellBookIds)
        ? profile.spellBookIds
        : [];
}

function getSpellDisplayMode(profile) {
  return (
    safe(profile?.spellsMeta?.mode, "") ||
    safe(profile?.spells?.mode, "") ||
    safe(LSS_STATE.raw?.spells?.mode, "") ||
    "list"
  );
}

function weaponAttackBonus(profile, weapon) {
  const ability = String(weapon?.ability || "str").toLowerCase();
  const abilityMod = getStatModifier(profile, ability);
  const prof = weapon?.isProf ? getProficiencyBonus(profile) : 0;
  const extra = toNumber(weapon?.modBonus?.value ?? weapon?.modBonus ?? 0, 0);
  const computed = abilityMod + prof + extra;

  const explicitRaw = weapon?.mod?.value;
  if (explicitRaw !== undefined && explicitRaw !== null && explicitRaw !== "") {
    const cleaned = String(explicitRaw).replace(/[^\d+-]/g, "");
    const explicit = toNumber(cleaned, computed);

    if (explicit === 0 && computed !== 0) return computed;
    if (Math.abs(explicit - computed) <= 1) return explicit;
  }

  return computed;
}

function normalizeWeaponDamage(weapon) {
  return safe(unwrapValue(weapon?.dmg, "—"), "—");
}

function normalizeWeaponName(weapon) {
  return safe(unwrapValue(weapon?.name, "Без названия"), "Без названия");
}

function getSpellCardsExpanded(profile) {
  const candidates = [
    profile?.spellCards,
    profile?.spellsCards,
    profile?.spellsMeta?.cards,
    profile?.spellsMeta?.preparedExpanded,
    profile?.spellsMeta?.bookExpanded,
    profile?.preparedSpellsExpanded,
    profile?.bookSpellsExpanded,
    profile?.spellsExpanded,
    profile?.spellbook,
    profile?.spellsList,
    LSS_STATE.raw?.spellCards,
    LSS_STATE.raw?.spellsCards,
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
  }

  return [];
}

function normalizeSpellCard(card, index = 0) {
  if (!card || typeof card !== "object") {
    return {
      id: `spell-${index}`,
      name: `Заклинание ${index + 1}`,
      level: "",
      school: "",
      time: "",
      range: "",
      duration: "",
      components: "",
      description: "",
      notes: "",
    };
  }

  return {
    id: card.id || card.external_id || card._id || card.slug || `spell-${index}`,
    catalogId: card.catalog_id || card.id || card._id || "",
    externalId: card.external_id || "",
    name: card.name || card.ru_name || card.title || card.label || card.en_name || `Заклинание ${index + 1}`,
    level: card.level ?? card.circle ?? card.tier ?? card.spell_level ?? "",
    school: card.school || card.schoolName || card.school_ru || card.type || "",
    time: card.casting_time || card.castingTime || card.time || card.castTime || "",
    range: card.range || card.distance || "",
    duration: card.duration || card.length || "",
    components: joinNonEmpty([card.components_display, card.components?.display, card.components, card.materials]),
    description: card.description || card.summary || card.text || card.effect || card.body || "",
    notes: card.notes || card.meta || (card.bridge_confidence ? `bridge: ${card.bridge_confidence}` : ""),
    prepared: Boolean(card.prepared),
    sourceKind: card.source_kind || "",
  };
}


// ------------------------------------------------------------
// 🎒 STRUCTURED INVENTORY / EQUIPMENT SOURCE ENGINE
// ------------------------------------------------------------
const LSS_ITEM_SLOT_LABELS = {
  body: "Доспех",
  main_hand: "Основная рука",
  off_hand: "Вторая рука",
  head: "Голова",
  neck: "Шея",
  cloak: "Плащ",
  hands: "Руки",
  feet: "Обувь",
  ring: "Кольцо",
  belt: "Пояс",
  accessory: "Аксессуар",
  inventory: "Инвентарь",
};

const LSS_MULTI_ITEM_SLOTS = new Set(["ring", "accessory", "inventory"]);

function makeLssItemInstanceId(itemId = "item") {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `lss-item-${normalizeGuideLookup(itemId) || "item"}-${random}`;
}

function normalizeLssInventoryEntry(entry, index = 0) {
  if (!entry) return null;
  if (typeof entry === "string") {
    return {
      instance_id: `legacy-item-${index}-${normalizeGuideLookup(entry) || index}`,
      catalog_id: "",
      name: compactText(entry),
      quantity: 1,
      equipped: false,
      attuned: false,
      slot: "inventory",
      charges_current: 0,
      charges_max: 0,
      custom: true,
      automation_approved: false,
      snapshot: null,
    };
  }
  const catalogId = String(entry.catalog_id || entry.catalogId || entry.item_id || entry.id || "").trim();
  const catalog = findLssCatalogItem(catalogId);
  const snapshotRaw = entry.snapshot && typeof entry.snapshot === "object" ? entry.snapshot : null;
  const snapshot = snapshotRaw ? normalizeParsedItemSourceEntry(snapshotRaw, index, snapshotRaw.source_kind || "snapshot") : null;
  const source = catalog || snapshot || normalizeParsedItemSourceEntry(entry, index, entry.source_kind || "legacy");
  const name = compactText(entry.name || source?.name || `Предмет ${index + 1}`);
  const maxCharges = Math.max(0, toNumber(entry.charges_max ?? entry.chargesMax ?? source?.charges?.max, 0));
  const currentCharges = clampNumber(entry.charges_current ?? entry.chargesCurrent ?? source?.charges?.current, 0, maxCharges || null, maxCharges);
  const slot = normalizeLssItemSlot(entry.slot || source?.equip?.slot, source || { name });
  return {
    ...entry,
    instance_id: String(entry.instance_id || entry.instanceId || makeLssItemInstanceId(catalogId || name)),
    catalog_id: catalogId || source?.catalog_id || source?.id || "",
    name,
    quantity: Math.max(1, Math.trunc(toNumber(entry.quantity, 1))),
    equipped: Boolean(entry.equipped),
    attuned: Boolean(entry.attuned),
    slot,
    charges_current: currentCharges,
    charges_max: maxCharges,
    custom: Boolean(entry.custom || !catalogId),
    automation_approved: Boolean(entry.automation_approved || entry.automationApproved),
    snapshot: compactLssItemSnapshot(source),
  };
}

function getLssInventory(profile) {
  const candidates = [profile?.inventory, profile?.items, profile?.equipped_items];
  const list = candidates.find((value) => Array.isArray(value)) || [];
  return list.map(normalizeLssInventoryEntry).filter(Boolean);
}

function getLssInventoryItemSource(instance) {
  if (!instance) return null;
  const catalog = findLssCatalogItem(instance.catalog_id);
  if (catalog) return catalog;
  if (instance.snapshot) return normalizeParsedItemSourceEntry(instance.snapshot, 0, instance.snapshot.source_kind || "snapshot");
  return normalizeParsedItemSourceEntry(instance, 0, "legacy");
}

function saveLssInventory(inventory, toastMessage = "Снаряжение обновлено") {
  if (!LSS_STATE.profile) return;
  const profile = cloneData(LSS_STATE.profile);
  profile.inventory = normalizeArray(inventory).map(normalizeLssInventoryEntry).filter(Boolean);
  setLssData(profile, { persistLocal: true, source: "manual" });
  renderLSS();
  if (toastMessage) showToast(toastMessage);
}

function addLssCatalogItem(itemId) {
  if (!LSS_STATE.profile) return;
  const item = findLssCatalogItem(itemId);
  if (!item) {
    showToast("Предмет не найден в загруженном каталоге");
    return;
  }
  const inventory = getLssInventory(LSS_STATE.profile);
  inventory.push(normalizeLssInventoryEntry({
    instance_id: makeLssItemInstanceId(item.id),
    catalog_id: item.id,
    name: item.name,
    quantity: 1,
    equipped: false,
    attuned: false,
    slot: item.equip?.slot || normalizeLssItemSlot("", item),
    charges_current: item.charges?.current ?? item.charges?.max ?? 0,
    charges_max: item.charges?.max ?? item.charges?.current ?? 0,
    snapshot: compactLssItemSnapshot(item),
  }, inventory.length));
  saveLssInventory(inventory, `${item.name} добавлен в инвентарь`);
}

function itemUsesTwoHands(source) {
  const handedness = String(source?.weapon?.handedness || "").toLowerCase();
  const properties = normalizeArray(source?.weapon?.properties || []).map((value) => String(value).toLowerCase());
  return handedness === "two_handed" || properties.includes("two_handed");
}

function toggleLssItemEquipped(instanceId) {
  const inventory = getLssInventory(LSS_STATE.profile);
  const index = inventory.findIndex((item) => item.instance_id === instanceId);
  if (index < 0) return;
  const current = inventory[index];
  const source = getLssInventoryItemSource(current);
  if (!source?.equip?.equippable && !source?.weapon && !source?.armor && !source?.attunement_required) {
    showToast("Этот предмет не отмечен как экипируемый");
    return;
  }
  const nextEquipped = !current.equipped;
  if (nextEquipped) {
    const slot = current.slot || normalizeLssItemSlot(source?.equip?.slot, source);
    if (!LSS_MULTI_ITEM_SLOTS.has(slot)) {
      inventory.forEach((item, itemIndex) => {
        if (itemIndex !== index && item.equipped && item.slot === slot) item.equipped = false;
      });
    }
    if (slot === "main_hand" && itemUsesTwoHands(source)) {
      inventory.forEach((item, itemIndex) => {
        if (itemIndex !== index && item.equipped && item.slot === "off_hand") item.equipped = false;
      });
    }
    if (slot === "off_hand") {
      inventory.forEach((item, itemIndex) => {
        if (itemIndex === index || !item.equipped || item.slot !== "main_hand") return;
        if (itemUsesTwoHands(getLssInventoryItemSource(item))) item.equipped = false;
      });
    }
    current.slot = slot;
  }
  current.equipped = nextEquipped;
  inventory[index] = current;
  saveLssInventory(inventory, nextEquipped ? `${current.name} экипирован` : `${current.name} снят`);
}

function toggleLssItemAttuned(instanceId) {
  const inventory = getLssInventory(LSS_STATE.profile);
  const index = inventory.findIndex((item) => item.instance_id === instanceId);
  if (index < 0) return;
  const current = inventory[index];
  const source = getLssInventoryItemSource(current);
  if (!source?.attunement_required) {
    showToast("Этот предмет не требует настройки");
    return;
  }
  const nextAttuned = !current.attuned;
  if (nextAttuned) {
    const attunedCount = inventory.filter((item, itemIndex) => itemIndex !== index && item.attuned).length;
    if (attunedCount >= 3) {
      showToast("Лимит настройки: 3 предмета");
      return;
    }
  }
  current.attuned = nextAttuned;
  inventory[index] = current;
  saveLssInventory(inventory, nextAttuned ? `${current.name}: настройка завершена` : `${current.name}: настройка снята`);
}

function toggleLssItemAutomationApproval(instanceId) {
  const inventory = getLssInventory(LSS_STATE.profile);
  const index = inventory.findIndex((item) => item.instance_id === instanceId);
  if (index < 0) return;
  const current = inventory[index];
  const source = getLssInventoryItemSource(current);
  if (!lssItemRequiresParserReview(source)) {
    showToast("Этот предмет не требует ручного подтверждения парсинга");
    return;
  }
  current.automation_approved = !current.automation_approved;
  inventory[index] = current;
  saveLssInventory(
    inventory,
    current.automation_approved
      ? `${current.name}: механика подтверждена для автоматизации`
      : `${current.name}: автоматизация отключена`
  );
}

function removeLssInventoryItem(instanceId) {
  const inventory = getLssInventory(LSS_STATE.profile);
  const current = inventory.find((item) => item.instance_id === instanceId);
  if (!current) return;
  if (!confirm(`Удалить предмет «${current.name}» из инвентаря?`)) return;
  saveLssInventory(inventory.filter((item) => item.instance_id !== instanceId), `${current.name} удалён`);
}

function adjustLssItemCharge(instanceId, delta) {
  const inventory = getLssInventory(LSS_STATE.profile);
  const index = inventory.findIndex((item) => item.instance_id === instanceId);
  if (index < 0) return;
  const item = inventory[index];
  if (!item.charges_max) return;
  item.charges_current = clampNumber(item.charges_current + delta, 0, item.charges_max, item.charges_current);
  inventory[index] = item;
  saveLssInventory(inventory, `${item.name}: заряды ${item.charges_current}/${item.charges_max}`);
}

function getPersistentMagicBonuses(source) {
  const bonuses = normalizeArray(source?.mechanics?.bonuses || []);
  return bonuses.filter((bonus) => {
    if (!bonus || typeof bonus !== "object") return false;
    const text = String(bonus.source_text || "").toLowerCase();
    if (bonus.type === "attack_and_damage") return true;
    if (bonus.type === "armor_class") {
      return /пока\s+(?:вы\s+)?носите|пока\s+(?:вы\s+)?держите|этот\s+доспех|этот\s+щит/.test(text);
    }
    return false;
  }).map((bonus) => ({ ...bonus, value: toNumber(bonus.value, 0) }));
}

function lssItemRequiresParserReview(source) {
  return Boolean(source?.flags?.requires_review || source?.review?.needs_review);
}

function isLssItemAutomationApproved(instance, source) {
  return !lssItemRequiresParserReview(source) || Boolean(instance?.automation_approved);
}

function isLssItemEffectActive(instance, source) {
  if (!instance?.equipped) return false;
  if (source?.attunement_required && !instance.attuned) return false;
  // Parsed magic items remain readable cards, but their numeric effects do not
  // silently change AC/attacks until the user confirms this particular item.
  if (!isLssItemAutomationApproved(instance, source)) return false;
  return true;
}

function calculateLssArmorAc(profile, source) {
  const armor = source?.armor;
  if (!armor || normalizeLssItemSlot(source?.equip?.slot, source) === "off_hand") return null;
  const dex = getStatModifier(profile, "dex");
  if (Number.isFinite(Number(armor.armor_class)) && Number(armor.armor_class)>0) return Number(armor.armor_class);
  const text = String(armor.armor_class_text || "").replace(/ё/g, "е").toLowerCase();
  const base = Number((text.match(/\d+/) || [])[0]);
  if (!Number.isFinite(base) || base<=0) return null;
  if (/модификатор\s+лов/.test(text)) {
    const dexPart = /макс\.?\s*2|max\.?\s*2/.test(text) ? Math.min(2, dex) : dex;
    return base + dexPart;
  }
  return base;
}

function inferLssWeaponAbility(profile, source) {
  const weapon = source?.weapon || {};
  const role = String(weapon.combat_role || "").toLowerCase();
  const properties = normalizeArray(weapon.properties || []).map((value) => String(value).toLowerCase());
  if (role === "ranged" || properties.includes("ammunition") || properties.includes("range")) return "dex";
  if (properties.includes("finesse")) return getStatModifier(profile, "dex") >= getStatModifier(profile, "str") ? "dex" : "str";
  return "str";
}

function hasLssItemProficiency(profile, source) {
  const group = String(source?.equip?.proficiency_group || source?.weapon?.proficiency_group || "").toLowerCase();
  if (!group) return true;
  const classGuide = getLssClassGuide(unwrapValue(profile?.info?.charClass, ""));
  const classText = `${classGuide?.weapons || ""} ${classGuide?.armor || ""}`.toLowerCase();
  const manualText = getRichTextPlainLines(profile?.prof?.value?.data || profile?.prof?.value || profile?.prof).join(" ").toLowerCase();
  const explicit = normalizeArray(profile?.item_proficiencies || profile?.proficiencies || []).map((value) => String(value).toLowerCase());
  const haystack = `${classText} ${manualText} ${explicit.join(" ")}`;
  if (group === "simple") return /прост/.test(haystack) || /все\s+оруж/.test(haystack);
  if (group === "martial") return /воинск/.test(haystack) || /все\s+оруж/.test(haystack);
  if (group === "shield") return /щит/.test(haystack);
  if (/legkaya|light/.test(group)) return /легк/.test(haystack) || /все\s+доспех/.test(haystack);
  if (/srednyaya|medium/.test(group)) return /средн/.test(haystack) || /все\s+доспех/.test(haystack);
  if (/tyazhelaya|heavy/.test(group)) return /тяжел|тяжёл/.test(haystack) || /все\s+доспех/.test(haystack);
  return haystack.includes(group) || haystack.includes(String(source?.name || "").toLowerCase());
}

function compileLssCatalogWeapon(profile, instance, source) {
  if (!source?.weapon || !instance?.equipped || !isLssItemEffectActive(instance, source)) return null;
  const ability = inferLssWeaponAbility(profile, source);
  const abilityMod = getStatModifier(profile, ability);
  const proficient = hasLssItemProficiency(profile, source);
  const proficiencyBonus = proficient ? getProficiencyBonus(profile) : 0;
  const magicBonus = getPersistentMagicBonuses(source)
    .filter((bonus) => bonus.type === "attack_and_damage")
    .reduce((best, bonus) => Math.max(best, toNumber(bonus.value, 0)), 0);
  const damage = source.weapon.damage || {};
  const baseDice = String(damage.dice || "").replace(/(\d)\s*[кК]\s*(\d)/g, "$1d$2").toLowerCase();
  const damageBonus = abilityMod + magicBonus;
  const range = source.weapon.range;
  const attackType = String(source.weapon.combat_role || "").toLowerCase() === "ranged" || range ? "ranged" : "melee";
  return {
    id: instance.instance_id,
    catalog_id: source.id,
    name: source.name,
    ability,
    proficient,
    proficiency_group: source.equip?.proficiency_group || source.weapon?.proficiency_group || "",
    attack_bonus: abilityMod + proficiencyBonus + magicBonus,
    formula: baseDice ? `${baseDice}${damageBonus > 0 ? `+${damageBonus}` : damageBonus < 0 ? damageBonus : ""}` : "",
    damage_type: damage.type || damage.type_key || "",
    damage_raw: damage.raw || baseDice,
    formula_valid: Boolean(baseDice),
    attack_type: attackType,
    range: range ? `${range.normal_ft || ""}${range.long_ft ? `/${range.long_ft}` : ""} ft` : "5 ft",
    properties: normalizeArray(source.weapon.properties || []),
    magic_bonus: magicBonus,
    source_type: "item",
    source_id: source.id,
    source_name: source.name,
    item_instance_id: instance.instance_id,
  };
}

function compileLssItemSources(profile) {
  const inventory = getLssInventory(profile);
  const compiledItems = [];
  const passives = [];
  const actions = [];
  const warnings = [];
  const acSources = [];
  const weaponActions = [];
  let bodyArmorAc = null;
  let bodyArmorName = "";
  let shieldBonus = 0;
  let persistentAcBonus = 0;

  inventory.forEach((instance) => {
    const source = getLssInventoryItemSource(instance);
    const active = isLssItemEffectActive(instance, source);
    const attunementBlocked = Boolean(instance.equipped && source?.attunement_required && !instance.attuned);
    const reviewBlocked = Boolean(instance.equipped && lssItemRequiresParserReview(source) && !instance.automation_approved);
    const slot = instance.slot || normalizeLssItemSlot(source?.equip?.slot, source);
    const persistentBonuses = getPersistentMagicBonuses(source);
    const itemRecord = {
      instance_id: instance.instance_id,
      catalog_id: source?.id || instance.catalog_id || "",
      name: instance.name || source?.name || "Предмет",
      quantity: instance.quantity,
      equipped: Boolean(instance.equipped),
      attuned: Boolean(instance.attuned),
      attunement_required: Boolean(source?.attunement_required),
      active,
      slot,
      rarity: source?.rarity || "common",
      rarity_display: source?.rarity_display || source?.rarity || "Обычный",
      source_family: source?.source_family || "",
      charges_current: instance.charges_current,
      charges_max: instance.charges_max,
      review_required: lssItemRequiresParserReview(source),
      automation_approved: Boolean(instance.automation_approved),
      automation_blocked: reviewBlocked,
    };
    compiledItems.push(itemRecord);
    if (!source) {
      warnings.push(`${itemRecord.name}: источник каталога не найден`);
      return;
    }
    if (attunementBlocked) warnings.push(`${itemRecord.name}: экипирован, но не настроен`);
    if (reviewBlocked) warnings.push(`${itemRecord.name}: числовая автоматика заблокирована до подтверждения парсинга`);
    if (source?.equip?.requires_proficiency && instance.equipped && !hasLssItemProficiency(profile, source)) {
      warnings.push(`${itemRecord.name}: владение не подтверждено`);
    }
    if (!active) return;

    if (source.armor) {
      const slotKey = normalizeLssItemSlot(source?.equip?.slot, source);
      if (slotKey === "off_hand" || source.armor.ac_bonus) {
        const bonus = Math.max(0, toNumber(source.armor.ac_bonus, 0));
        shieldBonus += bonus;
        if (bonus) acSources.push({ source_type: "item", source_id: source.id, source_name: source.name, type: "shield", value: bonus });
      } else {
        const ac = calculateLssArmorAc(profile, source);
        if (Number.isFinite(ac) && (bodyArmorAc === null || ac > bodyArmorAc)) {
          bodyArmorAc = ac;
          bodyArmorName = source.name;
        }
      }
    }

    persistentBonuses.forEach((bonus) => {
      if (bonus.type === "armor_class") {
        persistentAcBonus += toNumber(bonus.value, 0);
        acSources.push({ source_type: "item", source_id: source.id, source_name: source.name, type: "armor_class", value: toNumber(bonus.value, 0), raw: bonus.source_text || "" });
      }
    });

    normalizeArray(source?.mechanics?.passives || []).forEach((passive, index) => passives.push({
      id: `${instance.instance_id}:passive:${index}`,
      source_type: "item",
      source_id: source.id,
      source_name: source.name,
      name: passive.name || passive.title || `Пассивное свойство ${index + 1}`,
      trigger: passive.trigger || "equipped_or_held",
      effect: passive.effect || passive.source_text || "",
      confidence: passive.confidence || "manual",
      automation: "card",
    }));
    normalizeArray(source?.mechanics?.granted_actions || []).forEach((action, index) => actions.push({
      id: `${instance.instance_id}:action:${index}`,
      source_type: "item",
      source_id: source.id,
      source_name: source.name,
      name: action.name || action.title || `Действие предмета ${index + 1}`,
      activation: action.activation || "action",
      trigger: action.trigger || "on_use",
      target: action.target || "varies",
      effect: action.effect || action.source_text || "",
      damage: action.damage || null,
      damage_dice: normalizeArray(action.damage_dice || []),
      damage_type: action.damage_type || "",
      confidence: action.confidence || "manual",
      charges_current: instance.charges_current,
      charges_max: instance.charges_max,
      automation: "gm_confirm",
    }));

    const weapon = compileLssCatalogWeapon(profile, instance, source);
    if (weapon) weaponActions.push(weapon);
  });

  if (bodyArmorAc !== null) acSources.unshift({ source_type: "item", source_id: "body-armor", source_name: bodyArmorName, type: "armor_base", value: bodyArmorAc });
  const sheetAc = Math.max(0, toNumber(unwrapValue(profile?.vitality?.ac, 10), 10));
  const calculatedAc = bodyArmorAc !== null ? bodyArmorAc + shieldBonus + persistentAcBonus : null;
  const authoritative = Boolean(profile?.item_ac_authoritative && calculatedAc !== null);
  const effectiveAc = authoritative ? calculatedAc : sheetAc;
  const attunedCount = inventory.filter((item) => item.attuned).length;
  if (attunedCount > 3) warnings.push(`Настроено ${attunedCount} предмета(ов): лимит 3`);

  return {
    inventory: compiledItems,
    equipped_count: compiledItems.filter((item) => item.equipped).length,
    active_count: compiledItems.filter((item) => item.active).length,
    attuned_count: attunedCount,
    attunement_limit: 3,
    review_blocked_count: compiledItems.filter((item) => item.automation_blocked).length,
    review_approved_count: compiledItems.filter((item) => item.review_required && item.automation_approved).length,
    passives,
    actions,
    weapons: weaponActions,
    ac: {
      sheet: sheetAc,
      calculated: calculatedAc,
      effective: effectiveAc,
      authoritative,
      body_armor: bodyArmorName,
      shield_bonus: shieldBonus,
      persistent_bonus: persistentAcBonus,
      sources: acSources,
    },
    warnings: Array.from(new Set(warnings)),
    catalog_status: LSS_STATE.itemCatalogStatus,
    catalog_count: LSS_STATE.itemCatalog.length,
    catalog_sources: cloneData(LSS_STATE.itemCatalogSources || []),
  };
}

function applyLssCalculatedEquipmentAc() {
  if (!LSS_STATE.profile) return;
  const compiled = compileLssItemSources(LSS_STATE.profile);
  if (compiled.ac.calculated === null) {
    showToast("Экипированный доспех не даёт полной формулы КД");
    return;
  }
  const profile = cloneData(LSS_STATE.profile);
  profile.vitality = profile.vitality || {};
  profile.vitality.ac = preserveValueNode(profile.vitality.ac, compiled.ac.calculated);
  profile.item_ac_authoritative = true;
  setLssData(profile, { persistLocal: true, source: "manual" });
  renderLSS();
  showToast(`КД из экипировки применён: ${compiled.ac.calculated}`);
}

// ------------------------------------------------------------
// 🧠 LEVEL 1–20 PROFILE COMPILER / IMPORT AUDIT
// ------------------------------------------------------------
// Этот слой не переписывает пользовательский лист. Он собирает безопасный
// исполняемый профиль и отдельно отмечает места, где исходные данные требуют
// подтверждения. Особенно важно для старых импортов: бонусы расы/подрасы не
// применяются повторно без source_key, поэтому характеристики не задваиваются.

const LSS_FULL_CASTER_SLOTS = {
  1: [2], 2: [3], 3: [4, 2], 4: [4, 3], 5: [4, 3, 2],
  6: [4, 3, 3], 7: [4, 3, 3, 1], 8: [4, 3, 3, 2], 9: [4, 3, 3, 3, 1],
  10: [4, 3, 3, 3, 2], 11: [4, 3, 3, 3, 2, 1], 12: [4, 3, 3, 3, 2, 1],
  13: [4, 3, 3, 3, 2, 1, 1], 14: [4, 3, 3, 3, 2, 1, 1],
  15: [4, 3, 3, 3, 2, 1, 1, 1], 16: [4, 3, 3, 3, 2, 1, 1, 1],
  17: [4, 3, 3, 3, 2, 1, 1, 1, 1], 18: [4, 3, 3, 3, 3, 1, 1, 1, 1],
  19: [4, 3, 3, 3, 3, 2, 1, 1, 1], 20: [4, 3, 3, 3, 3, 2, 2, 1, 1],
};

const LSS_HALF_CASTER_SLOTS = {
  1: [], 2: [2], 3: [3], 4: [3], 5: [4, 2], 6: [4, 2], 7: [4, 3],
  8: [4, 3], 9: [4, 3, 2], 10: [4, 3, 2], 11: [4, 3, 3], 12: [4, 3, 3],
  13: [4, 3, 3, 1], 14: [4, 3, 3, 1], 15: [4, 3, 3, 2], 16: [4, 3, 3, 2],
  17: [4, 3, 3, 3, 1], 18: [4, 3, 3, 3, 1], 19: [4, 3, 3, 3, 2],
  20: [4, 3, 3, 3, 2],
};

const LSS_ARTIFICER_SLOTS = {
  1: [2], 2: [2], 3: [3], 4: [3], 5: [4, 2], 6: [4, 2], 7: [4, 3],
  8: [4, 3], 9: [4, 3, 2], 10: [4, 3, 2], 11: [4, 3, 3], 12: [4, 3, 3],
  13: [4, 3, 3, 1], 14: [4, 3, 3, 1], 15: [4, 3, 3, 2], 16: [4, 3, 3, 2],
  17: [4, 3, 3, 3, 1], 18: [4, 3, 3, 3, 1], 19: [4, 3, 3, 3, 2],
  20: [4, 3, 3, 3, 2],
};

const LSS_PACT_SLOTS = {
  1: { slots: 1, level: 1 }, 2: { slots: 2, level: 1 }, 3: { slots: 2, level: 2 },
  4: { slots: 2, level: 2 }, 5: { slots: 2, level: 3 }, 6: { slots: 2, level: 3 },
  7: { slots: 2, level: 4 }, 8: { slots: 2, level: 4 }, 9: { slots: 2, level: 5 },
  10: { slots: 2, level: 5 }, 11: { slots: 3, level: 5 }, 12: { slots: 3, level: 5 },
  13: { slots: 3, level: 5 }, 14: { slots: 3, level: 5 }, 15: { slots: 3, level: 5 },
  16: { slots: 3, level: 5 }, 17: { slots: 4, level: 5 }, 18: { slots: 4, level: 5 },
  19: { slots: 4, level: 5 }, 20: { slots: 4, level: 5 },
};

function compactText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizeLssRuntimeDamage(value) {
  const raw = compactText(unwrapValue(value, ""));
  if (!raw) return { raw: "", formula: "", damage_type: "", valid: false };
  const normalized = raw
    .replace(/(\d)\s*[кК]\s*(\d)/g, "$1d$2")
    .replace(/[×хХ]/g, "x")
    .replace(/\s*([+-])\s*/g, "$1")
    .trim();
  const formulaMatch = normalized.match(/\b(\d+d\d+(?:[+-]\d+)?)\b/i);
  const formula = formulaMatch?.[1]?.toLowerCase() || "";
  const tail = formulaMatch ? normalized.slice((formulaMatch.index || 0) + formulaMatch[0].length).trim() : "";
  return {
    raw,
    formula,
    damage_type: tail.replace(/^[,;:\-–—]+\s*/, ""),
    valid: Boolean(formula),
  };
}

function normalizeLssConditionList(profile) {
  const values = [profile?.conditions, profile?.vitality?.conditions, profile?.active_conditions]
    .flatMap((value) => Array.isArray(value) ? value : (value ? String(value).split(/[,;]+/) : []))
    .map((value) => compactText(unwrapValue(value, "")))
    .filter(Boolean);
  return Array.from(new Set(values));
}


// ------------------------------------------------------------
// 🧬 STRUCTURED MULTICLASS CONTRACT
// ------------------------------------------------------------
// Каноническая форма хранится в profile.class_progression. Старое текстовое
// поле info.multiclass поддерживается только как импортный fallback.
// Один и тот же класс нельзя добавлять дважды: при нормализации его уровни
// объединяются, а audit сообщает о дубликате.

const LSS_THIRD_CASTER_SLOTS = {
  1: [], 2: [], 3: [2], 4: [3], 5: [3], 6: [3], 7: [4, 2],
  8: [4, 2], 9: [4, 2], 10: [4, 3], 11: [4, 3], 12: [4, 3],
  13: [4, 3, 2], 14: [4, 3, 2], 15: [4, 3, 2], 16: [4, 3, 3],
  17: [4, 3, 3], 18: [4, 3, 3], 19: [4, 3, 3, 1], 20: [4, 3, 3, 1],
};

function getLssClassGuideByAny(value) {
  return getLssClassGuide(value) || getRulesClassList().find((guide) => {
    const needle = normalizeGuideLookup(value);
    return needle && [guide?.id, guide?.label, ...(guide?.aliases || [])].some((item) => normalizeGuideLookup(item) === needle);
  }) || null;
}

function normalizeLssClassProgressionEntry(raw, index = 0) {
  const source = raw && typeof raw === "object" ? raw : { class_name: raw };
  const requestedClass = compactText(source.class_id || source.class_name || source.name || source.label || "");
  const guide = getLssClassGuideByAny(requestedClass);
  const className = guide?.label || requestedClass;
  const classId = guide?.id || normalizeGuideLookup(requestedClass);
  const level = clampNumber(source.level ?? source.class_level ?? 1, 1, 20, 1);
  const requestedSubclass = compactText(source.subclass_name || source.subclass || source.subclass_id || "");
  const subclassGuide = guide ? getLssSubclassGuide(guide.label, requestedSubclass) : null;
  return {
    id: compactText(source.id || `class-row-${index + 1}`),
    class_id: classId,
    class_name: className,
    level,
    subclass_id: subclassGuide?.id || compactText(source.subclass_id || ""),
    subclass_name: subclassGuide?.label || requestedSubclass,
    is_starting_class: Boolean(source.is_starting_class || source.starting || index === 0),
    source: compactText(source.source || "lss_constructor"),
    resolved: Boolean(guide?.id),
  };
}

function parseLegacyLssMulticlassText(profile) {
  const raw = compactText(unwrapValue(profile?.info?.multiclass, ""));
  if (!raw) return [];
  return raw.split(/\s*(?:\/|;|\||\+)\s*/).map((chunk, index) => {
    const value = compactText(chunk);
    if (!value) return null;
    const levelMatch = value.match(/(?:^|\s)(\d{1,2})\s*(?:ур(?:ов(?:ень|ня|ней)?)?\.?|lvl|level)?\s*$/i);
    const level = levelMatch ? clampNumber(levelMatch[1], 1, 20, 1) : 1;
    let body = levelMatch ? compactText(value.slice(0, levelMatch.index)) : value;
    let subclassName = "";
    const subclassMatch = body.match(/\(([^)]+)\)\s*$/);
    if (subclassMatch) {
      subclassName = compactText(subclassMatch[1]);
      body = compactText(body.slice(0, subclassMatch.index));
    }
    return normalizeLssClassProgressionEntry({
      id: `legacy-class-row-${index + 1}`,
      class_name: body,
      subclass_name: subclassName,
      level,
      source: "legacy_multiclass_text",
      is_starting_class: index === 0,
    }, index);
  }).filter(Boolean);
}

function getLssClassProgressionContract(profile) {
  const info = profile?.info || {};
  const enabled = Boolean(unwrapValue(info.multiclassEnabled, false));
  const sheetLevel = clampNumber(unwrapValue(info.level, 1), 1, 20, 1);
  const primaryClassName = compactText(unwrapValue(info.charClass, ""));
  const primarySubclassName = compactText(unwrapValue(info.charSubclass, ""));
  const structured = Array.isArray(profile?.class_progression) ? profile.class_progression : [];
  const sourceRows = structured.length ? structured : (enabled ? parseLegacyLssMulticlassText(profile) : []);
  const normalizedSource = sourceRows.map(normalizeLssClassProgressionEntry).filter((row) => row.class_name || row.class_id);
  const primaryGuide = getLssClassGuideByAny(primaryClassName);
  const primaryId = primaryGuide?.id || normalizeGuideLookup(primaryClassName);
  const duplicateIds = [];
  const unknownRows = normalizedSource.filter((row) => !row.resolved).map((row) => row.class_name || row.class_id);

  if (!enabled) {
    const only = normalizeLssClassProgressionEntry({
      id: "class-row-primary",
      class_id: primaryId,
      class_name: primaryGuide?.label || primaryClassName,
      subclass_name: primarySubclassName,
      level: sheetLevel,
      is_starting_class: true,
      source: structured.length ? "class_progression" : "single_class",
    }, 0);
    return {
      enabled: false,
      source: structured.length ? "class_progression_disabled" : "single_class",
      rows: only.class_name ? [only] : [],
      total_level: sheetLevel,
      sheet_level: sheetLevel,
      level_mismatch: false,
      duplicate_class_ids: [],
      unknown_rows: only.resolved || !only.class_name ? [] : [only.class_name],
      legacy_text: "",
    };
  }

  let rows = normalizedSource;
  let primaryIndex = rows.findIndex((row) => row.class_id === primaryId || normalizeGuideLookup(row.class_name) === normalizeGuideLookup(primaryClassName));
  if (primaryIndex < 0 && primaryClassName) {
    const extras = rows.reduce((sum, row) => sum + row.level, 0);
    rows.unshift(normalizeLssClassProgressionEntry({
      id: "class-row-primary",
      class_id: primaryId,
      class_name: primaryGuide?.label || primaryClassName,
      subclass_name: primarySubclassName,
      level: Math.max(1, sheetLevel - extras),
      is_starting_class: true,
      source: structured.length ? "class_progression_primary_recovered" : "legacy_primary_recovered",
    }, 0));
    primaryIndex = 0;
  }

  rows = rows.map((row, index) => ({
    ...row,
    is_starting_class: index === primaryIndex || Boolean(row.is_starting_class && primaryIndex < 0),
    subclass_name: index === primaryIndex && primarySubclassName ? primarySubclassName : row.subclass_name,
  }));
  if (rows.length && !rows.some((row) => row.is_starting_class)) rows[0].is_starting_class = true;

  const merged = [];
  const byClass = new Map();
  rows.forEach((row) => {
    const key = row.class_id || normalizeGuideLookup(row.class_name);
    if (!key) return;
    if (!byClass.has(key)) {
      const copy = { ...row };
      byClass.set(key, copy);
      merged.push(copy);
      return;
    }
    duplicateIds.push(key);
    const target = byClass.get(key);
    target.level = clampNumber(target.level + row.level, 1, 20, target.level);
    target.is_starting_class = target.is_starting_class || row.is_starting_class;
    if (!target.subclass_name && row.subclass_name) {
      target.subclass_name = row.subclass_name;
      target.subclass_id = row.subclass_id;
    }
  });

  merged.sort((a, b) => Number(b.is_starting_class) - Number(a.is_starting_class));
  if (merged.length) {
    merged.forEach((row, index) => { row.is_starting_class = index === 0; });
  }
  const totalLevel = merged.reduce((sum, row) => sum + row.level, 0);
  const legacyText = merged.map((row) => `${row.class_name}${row.subclass_name ? ` (${row.subclass_name})` : ""} ${row.level}`).join(" / ");
  return {
    enabled: true,
    source: structured.length ? "class_progression" : "legacy_multiclass_text",
    rows: merged,
    total_level: totalLevel || sheetLevel,
    sheet_level: sheetLevel,
    level_mismatch: Boolean(totalLevel && totalLevel !== sheetLevel),
    duplicate_class_ids: Array.from(new Set(duplicateIds)),
    unknown_rows: Array.from(new Set(unknownRows)),
    legacy_text: legacyText,
  };
}

function getLssStructuredTotalLevel(profile) {
  const contract = getLssClassProgressionContract(profile);
  return clampNumber(contract.total_level || unwrapValue(profile?.info?.level, 1), 1, 20, 1);
}

function getLssMulticlassRequirementResult(profile, row) {
  const guide = getLssClassGuideByAny(row?.class_id || row?.class_name);
  if (!guide) return { ok: false, text: "класс не найден в rules", rules: [] };
  const result = evaluateMulticlassRule(profile, guide.id);
  return { ...result, class_id: guide.id, class_name: guide.label };
}

function getLssCasterKind(row) {
  const guide = row?.guide || getLssClassGuideByAny(row?.class_id || row?.class_name);
  const id = String(guide?.id || row?.class_id || "").toLowerCase();
  const subclassId = normalizeGuideLookup(row?.subclass_id || row?.subclass_name || "");
  if (id === "warlock") return "pact";
  if (id === "artificer") return "artificer";
  if (["paladin", "ranger"].includes(id)) return "half";
  if ((id === "fighter" && /misticheskiy_rytsar|мистический рыцарь|eldritch knight/.test(subclassId)) ||
      (id === "rogue" && /arcane trickster|мистический ловкач|чародейский плут/.test(subclassId))) return "third";
  if (guide?.spellcasting) return "full";
  return "none";
}

function slotsArrayToRows(row = []) {
  return normalizeArray(row).map((total, index) => ({ level: index + 1, total: Number(total || 0) })).filter((slot) => slot.total > 0);
}

function getExpectedSpellSlotsForProgression(contract) {
  const rows = normalizeArray(contract?.rows).map((row) => ({ ...row, guide: getLssClassGuideByAny(row.class_id || row.class_name) }));
  const contributors = rows.map((row) => ({ ...row, caster_kind: getLssCasterKind(row) })).filter((row) => row.caster_kind !== "none");
  const pactRow = contributors.find((row) => row.caster_kind === "pact");
  const normalCasters = contributors.filter((row) => row.caster_kind !== "pact");
  let slots = [];
  let casterLevel = 0;
  let type = "none";
  let usesMulticlassTable = false;

  if (normalCasters.length === 1) {
    const row = normalCasters[0];
    const lvl = clampNumber(row.level, 1, 20, 1);
    if (row.caster_kind === "third") {
      type = "third";
      slots = slotsArrayToRows(LSS_THIRD_CASTER_SLOTS[lvl] || []);
    } else {
      const single = getExpectedSingleClassSlots(row.guide, lvl);
      type = single.type;
      slots = normalizeArray(single.slots);
    }
  } else if (normalCasters.length > 1) {
    usesMulticlassTable = true;
    type = "multiclass";
    casterLevel = normalCasters.reduce((sum, row) => {
      if (row.caster_kind === "full") return sum + row.level;
      if (row.caster_kind === "half") return sum + Math.floor(row.level / 2);
      if (row.caster_kind === "artificer") return sum + Math.ceil(row.level / 2);
      if (row.caster_kind === "third") return sum + Math.floor(row.level / 3);
      return sum;
    }, 0);
    slots = slotsArrayToRows(LSS_FULL_CASTER_SLOTS[clampNumber(casterLevel, 0, 20, 0)] || []);
  }

  const pact = pactRow ? { ...(LSS_PACT_SLOTS[clampNumber(pactRow.level, 1, 20, 1)] || {}), class_id: pactRow.class_id, class_level: pactRow.level } : null;
  if (!normalCasters.length && pact) type = "pact";
  if (normalCasters.length && pact) type = `${type}+pact`;
  return {
    type,
    slots,
    pact,
    caster_level: casterLevel || null,
    uses_multiclass_table: usesMulticlassTable,
    contributors: contributors.map((row) => ({
      class_id: row.guide?.id || row.class_id,
      class_name: row.guide?.label || row.class_name,
      class_level: row.level,
      caster_kind: row.caster_kind,
      ability: row.guide?.spellAbility || row.guide?.raw?.spellcasting?.ability || "",
    })),
  };
}

function getActualLssPactSlot(profile) {
  const raw = profile?.spellsPact;
  if (!raw || typeof raw !== "object") return null;
  const total = Math.max(0, toNumber(unwrapValue(raw.slots ?? raw.total ?? raw.value, 0), 0));
  const filled = Math.max(0, toNumber(unwrapValue(raw.filled ?? raw.used, 0), 0));
  const level = Math.max(1, toNumber(unwrapValue(raw.level ?? raw.slot_level, 1), 1));
  return total ? { total, filled, level } : null;
}

function getLssClassProgressionDisplay(contract) {
  return normalizeArray(contract?.rows).map((row) => `${row.class_name} ${row.level}${row.subclass_name ? ` • ${row.subclass_name}` : ""}`).join(" / ");
}

function getExpectedSingleClassSlots(classGuide, level) {
  if (!classGuide?.spellcasting) return { type: "none", slots: [], pact: null };
  const classId = String(classGuide.id || "").toLowerCase();
  const lvl = clampNumber(level, 1, 20, 1);
  if (classId === "warlock") {
    return { type: "pact", slots: [], pact: LSS_PACT_SLOTS[lvl] || null };
  }
  let row = [];
  let type = "full";
  if (["paladin", "ranger"].includes(classId)) {
    type = "half";
    row = LSS_HALF_CASTER_SLOTS[lvl] || [];
  } else if (classId === "artificer") {
    type = "artificer";
    row = LSS_ARTIFICER_SLOTS[lvl] || [];
  } else {
    row = LSS_FULL_CASTER_SLOTS[lvl] || [];
  }
  return {
    type,
    slots: row.map((total, index) => ({ level: index + 1, total })),
    pact: null,
  };
}

function getActualLssSlotMap(profile) {
  const result = {};
  getSpellSlots(profile).forEach((slot) => {
    result[String(slot.level)] = { total: Number(slot.total || 0), filled: Number(slot.filled || 0) };
  });
  return result;
}

function getLssProgressionFeatures(classGuide, level) {
  const rows = getClassFeaturesUpToLevel(classGuide, level);
  return rows.flatMap((row) => (row.features || []).map((name) => ({
    source_type: "class",
    source_id: classGuide?.id || "",
    source_name: classGuide?.label || "Класс",
    level: Number(row.level || 1),
    name: compactText(name),
    confidence: "table_row",
  }))).filter((item) => item.name && !/^[—-]+$/.test(item.name));
}

function getLssSubclassProgressionFeatures(subclassGuide, level) {
  const rows = getSubclassFeaturesUpToLevel(subclassGuide, level);
  return rows.flatMap((row) => (row.features || []).map((feature) => ({
    source_type: "subclass",
    source_id: subclassGuide?.id || "",
    source_name: subclassGuide?.label || "Подкласс",
    level: Number(row.level || 1),
    name: compactText(typeof feature === "string" ? feature : (feature?.name || feature?.title || feature?.label || "")),
    raw: typeof feature === "object" ? (feature.raw || feature.text || feature.description || "") : "",
    confidence: "parsed_subclass",
  }))).filter((item) => item.name && !/^[—-]+$/.test(item.name));
}

function getLssSafeSourceBonusMap(profile) {
  const info = profile?.info || {};
  const className = unwrapValue(info.charClass, "");
  const raceName = unwrapValue(info.race, "");
  const raceGuide=getLssRaceGuide(raceName);
  const start=profile.starting_origin;
  const sources = [
    ["race", startRace(raceGuide,start && start.kind===startKind({raceGuide,subraceName:unwrapValue(info.subrace,"")}) ? start : null,unwrapValue(info.subrace,""))],
    ["subrace", getLssSubraceGuide(raceName, unwrapValue(info.subrace, ""))],
    ["background", getLssBackgroundGuide(unwrapValue(info.background, ""))],
    ["subclass", getLssSubclassGuide(className, unwrapValue(info.charSubclass, ""))],
  ];
  const records = [];
  const bySource = {};
  sources.forEach(([sourceType, guide]) => {
    const bonuses = normalizeAbilityBonusMap(getGuideAbilityBonuses(guide));
    if (!hasAbilityBonuses(bonuses)) return;
    bySource[sourceType] = bonuses;
    records.push({
      source_type: sourceType,
      source_id: guide?.id || "",
      source_name: guide?.label || sourceType,
      bonuses,
      source_key: `${sourceType}:${guide?.id || normalizeGuideLookup(guide?.label || "unknown")}:ability-bonus`,
      confidence: guide?.reviewFlags?.length ? "review" : "structured",
      review_flags: normalizeArray(guide?.reviewFlags || []),
    });
  });
  const lineage = mergeLineageAbilityBonusMaps(bySource.race || {}, bySource.subrace || {});
  const total = mergeAbilityBonusMaps(lineage, bySource.background || {}, bySource.subclass || {});
  return { total, records };
}

function getLssRulesDataContractSnapshot() {
  const rules = getLssRules();
  const buildReport = rules?.build_report || {};
  const races = Object.values(rules?.races || {});
  const classCount = Object.keys(rules?.classes || {}).length;
  const raceCount = races.length;
  const backgroundCount = Object.keys(rules?.backgrounds || {}).length;
  const featCount = Object.keys(rules?.feats || {}).length || getLssFeatList().length;
  const spellCount = Object.keys(rules?.spells || {}).length;
  const subraceCount = races.reduce((sum, race) => sum + normalizeArray(race?.subrace_options).length, 0);
  const unassignedTraitCount = races.reduce((sum, race) => sum + normalizeArray(race?.subrace_unassigned_traits).length, 0);
  const reviewedItems = normalizeArray(LSS_STATE.itemCatalog).filter((item) => lssItemRequiresParserReview(item)).length;
  return {
    loaded: Boolean(rules),
    source: LSS_STATE.constructorRulesSource,
    schema_version: rules?.schema_version || "",
    generated_at: rules?.generated_at || "",
    classes: classCount,
    races: raceCount,
    subraces: subraceCount,
    backgrounds: backgroundCount,
    feats: featCount,
    spells: spellCount,
    parser_warnings: toNumber(buildReport.warning_count, normalizeArray(buildReport.warnings).length),
    unassigned_subrace_traits: unassignedTraitCount,
    items: LSS_STATE.itemCatalog.length,
    items_requiring_review: reviewedItems,
  };
}

function getLssGrantAutomation(grant) {
  const type = String(grant?.type || "feature");
  const confidence = String(grant?.confidence || grant?.candidate_confidence || "").toLowerCase();
  const flags = normalizeArray(grant?.review_flags || grant?.flags);
  if (flags.length || /low|candidate|review/.test(confidence)) return "gm_confirm";
  const autoTypes = new Set([
    "ability_bonus", "saving_throw_proficiency", "skill_proficiency",
    "armor_proficiency", "weapon_proficiency", "tool_proficiency",
    "resistance", "immunity", "vision", "speed", "movement", "language",
  ]);
  if (autoTypes.has(type) && !/display_only/.test(confidence)) return "auto";
  if (/display_only/.test(confidence) || type === "feature") return "card";
  return "gm_confirm";
}

function compileLssGrantEffects(guide, sourceType, level = 20) {
  if (!guide) return [];
  const sourceId = guide.id || normalizeGuideLookup(guide.label || sourceType);
  return getGuideSourceGrants(guide).filter((grant) => {
    const grantLevel = toNumber(grant?.level, 0);
    return !grantLevel || grantLevel <= level;
  }).map((grant, index) => ({
    id: `${sourceType}:${sourceId}:${grant.id || normalizeGuideLookup(grant.name || grant.type || index)}:${index}`,
    source_type: sourceType,
    source_id: sourceId,
    source_name: guide.label || sourceType,
    type: grant.type || "feature",
    name: compactText(grant.name || grant.value || grant.type || "Особенность"),
    level: toNumber(grant.level, null),
    ability: grant.ability || "",
    value: grant.value ?? null,
    raw: compactText(grant.raw || grant.text || grant.text_preview || ""),
    confidence: grant.confidence || grant.candidate_confidence || "unknown",
    review_flags: normalizeArray(grant.review_flags || grant.flags),
    automation: getLssGrantAutomation(grant),
  }));
}

function compileLssFeatSources(profile, level = 1) {
  return normalizeArray(profile?.feats).map((record, index) => {
    const feat = getLssFeatByValue(record?.feat_id || record?.id || record?.name || "");
    const grants = feat ? normalizeArray(feat.sourceGrants || feat.raw?.source_grants) : [];
    return {
      id: record?.feat_id || record?.id || feat?.id || `feat-${index + 1}`,
      name: feat?.label || record?.name || "Неизвестная черта",
      source_key: record?.source_key || "",
      level: toNumber(record?.level, null),
      resolved: Boolean(feat),
      requirements: normalizeArray(feat?.requirements || []),
      review_required: Boolean(feat && (normalizeArray(feat.reviewFlags || feat.raw?.review_flags).length || grants.some((grant) => getLssGrantAutomation(grant) !== "auto"))),
      effects: grants.map((grant, grantIndex) => ({
        id: `feat:${feat?.id || index}:${grant.id || grantIndex}`,
        source_type: "feat",
        source_id: feat?.id || record?.feat_id || "",
        source_name: feat?.label || record?.name || "Черта",
        type: grant.type || "feat_rule",
        name: compactText(grant.name || grant.value || grant.type || "Правило черты"),
        level: toNumber(record?.level, null),
        raw: compactText(grant.raw || grant.text || ""),
        confidence: grant.confidence || "unknown",
        automation: getLssGrantAutomation(grant),
      })),
    };
  });
}

function compileLssSourceEffectContract(profile, guides, level, classFeatures, subclassFeatures) {
  const featSources = compileLssFeatSources(profile, level);
  const effects = [
    ...compileLssGrantEffects(guides.classGuide, "class", level),
    ...compileLssGrantEffects(guides.subclassGuide, "subclass", level),
    ...compileLssGrantEffects(guides.raceGuide, "race", level),
    ...compileLssGrantEffects(guides.subraceGuide, "subrace", level),
    ...compileLssGrantEffects(guides.backgroundGuide, "background", level),
    ...featSources.flatMap((feat) => feat.effects),
    ...normalizeArray(classFeatures).map((feature, index) => ({
      id: `class-feature:${guides.classGuide?.id || "class"}:${feature.level}:${index}`,
      ...feature,
      type: "class_feature",
      automation: "card",
    })),
    ...normalizeArray(subclassFeatures).map((feature, index) => ({
      id: `subclass-feature:${guides.subclassGuide?.id || "subclass"}:${feature.level}:${index}`,
      ...feature,
      type: "subclass_feature",
      automation: "card",
    })),
  ];
  const deduped = [];
  const seen = new Set();
  effects.forEach((effect) => {
    const key = [effect.source_type, effect.source_id, effect.type, normalizeGuideLookup(effect.name), effect.level || ""].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    deduped.push(effect);
  });
  return {
    all: deduped,
    auto: deduped.filter((effect) => effect.automation === "auto"),
    gm_confirm: deduped.filter((effect) => effect.automation === "gm_confirm"),
    cards: deduped.filter((effect) => effect.automation === "card"),
    feats: featSources,
    by_type: deduped.reduce((acc, effect) => {
      const key = effect.type || "feature";
      (acc[key] ||= []).push(effect);
      return acc;
    }, {}),
  };
}

function compileLssProgressionSourceEffectContract(profile, classRows, guides) {
  const featSources = compileLssFeatSources(profile, classRows.reduce((sum, row) => sum + row.level, 0));
  const effects = [
    ...compileLssGrantEffects(guides.raceGuide, "race", 20),
    ...compileLssGrantEffects(guides.subraceGuide, "subrace", 20),
    ...compileLssGrantEffects(guides.backgroundGuide, "background", 20),
    ...featSources.flatMap((feat) => feat.effects),
  ];
  classRows.forEach((row) => {
    effects.push(...compileLssGrantEffects(row.guide, "class", row.level));
    effects.push(...compileLssGrantEffects(row.subclassGuide, "subclass", row.level));
    row.classFeatures.forEach((feature, index) => effects.push({
      id: `class-feature:${row.class_id}:${feature.level}:${index}`,
      ...feature,
      source_id: row.class_id,
      source_name: row.class_name,
      type: "class_feature",
      automation: "card",
    }));
    row.subclassFeatures.forEach((feature, index) => effects.push({
      id: `subclass-feature:${row.subclass_id || row.class_id}:${feature.level}:${index}`,
      ...feature,
      source_id: row.subclass_id || row.class_id,
      source_name: row.subclass_name || row.class_name,
      type: "subclass_feature",
      automation: "card",
    }));
  });
  const deduped = [];
  const seen = new Set();
  effects.forEach((effect) => {
    const key = [effect.source_type, effect.source_id, effect.type, normalizeGuideLookup(effect.name), effect.level || ""].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    deduped.push(effect);
  });
  return {
    all: deduped,
    auto: deduped.filter((effect) => effect.automation === "auto"),
    gm_confirm: deduped.filter((effect) => effect.automation === "gm_confirm"),
    cards: deduped.filter((effect) => effect.automation === "card"),
    feats: featSources,
    by_type: deduped.reduce((acc, effect) => {
      const key = effect.type || "feature";
      (acc[key] ||= []).push(effect);
      return acc;
    }, {}),
  };
}

function getLssProgressionAttacksPerAction(classRows) {
  return Math.max(1, ...normalizeArray(classRows).map((row) => getLssAttacksPerAction(row.guide, row.classFeatures)));
}

function getLssAttacksPerAction(classGuide, classFeatures = []) {
  const names = normalizeArray(classFeatures).map((feature) => normalizeGuideLookup(feature?.name || feature));
  const fighter = String(classGuide?.id || "") === "fighter";
  if (fighter && names.some((name) => /дополнительная атака 3|extra attack 3/.test(name))) return 4;
  if (fighter && names.some((name) => /дополнительная атака 2|extra attack 2/.test(name))) return 3;
  if (names.some((name) => name.includes("дополнительная атака") || name.includes("extra attack"))) return 2;
  return 1;
}

function getLssCompiledSaveProficiency(profile, key, classGuide) {
  return hasSaveProficiency(profile, key) || normalizeArray(classGuide?.saves).includes(key);
}

function getLssCompiledSaveModifier(profile, key, classGuide) {
  return getStatModifier(profile, key) + (getLssCompiledSaveProficiency(profile, key, classGuide) ? getProficiencyBonus(profile) : 0);
}

function compileLssWeapons(profile, itemCompilation = null) {
  const weapons = Array.isArray(profile?.weaponsList) ? profile.weaponsList : [];
  const manualWeapons = weapons.map((weapon, index) => {
    const damage = normalizeLssRuntimeDamage(weapon?.dmg);
    const notes = compactText(unwrapValue(weapon?.notes, ""));
    const ranged = /метат|дальн|дистанц|лук|арбалет|стрел/i.test(`${notes} ${normalizeWeaponName(weapon)}`);
    return {
      id: weapon?.id || `weapon-${index + 1}`,
      name: normalizeWeaponName(weapon),
      ability: String(weapon?.ability || "str").toLowerCase(),
      proficient: Boolean(weapon?.isProf),
      attack_bonus: weaponAttackBonus(profile, weapon),
      formula: damage.formula,
      damage_type: damage.damage_type,
      damage_raw: damage.raw,
      formula_valid: damage.valid,
      attack_type: ranged ? "ranged" : "melee",
      range: ranged ? compactText(weapon?.range || notes.match(/\d+\s*\/?\s*\d*\s*(?:фут|ft)/i)?.[0] || "") : "5 ft",
      notes,
      source_type: "lss_weapon",
    };
  });
  const itemWeapons = normalizeArray(itemCompilation?.weapons || []);
  return [...manualWeapons, ...itemWeapons];
}

function getLssStoredResourceCurrent(profile, key, total) {
  const raw = profile?.resources?.[key] ?? profile?.resources?.[key.split(":").pop()];
  if (raw === undefined || raw === null) return total;
  return clampNumber(unwrapValue(raw?.current ?? raw?.value ?? raw, total), 0, Math.max(total, 999), total);
}

function makeLssClassResource(profile, classGuide, key, label, total, options = {}) {
  const classId = classGuide?.id || "class";
  const id = `${classId}:${key}`;
  const record = {
    id,
    key,
    label,
    source_class_id: classId,
    source_class_name: classGuide?.label || classId,
    total,
    current: Number.isFinite(Number(total)) ? getLssStoredResourceCurrent(profile, id, Number(total)) : null,
    restore: options.restore || "long_rest",
  };
  if (options.formula) record.formula = options.formula;
  if (options.once_per) record.once_per = options.once_per;
  if (options.activation) record.activation = options.activation;
  if (options.shared_pool) record.shared_pool = options.shared_pool;
  return record;
}

function deriveLssClassResources(classGuide, level, profile, subclassGuide = null) {
  const id = String(classGuide?.id || "").toLowerCase();
  const lvl = clampNumber(level, 1, 20, 1);
  const resources = [];
  const abilityUses = (key) => Math.max(1, getStatModifier(profile, key));
  if (id === "barbarian" && lvl >= 1) {
    const rageTable = [0, 2, 2, 3, 3, 3, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 6, 6, 6, Infinity];
    const total = rageTable[lvl];
    resources.push(makeLssClassResource(profile, classGuide, "rage", "Ярость", Number.isFinite(total) ? total : 999, { restore: "long_rest", formula: Number.isFinite(total) ? "" : "без ограничений" }));
  }
  if (id === "bard" && lvl >= 1) resources.push(makeLssClassResource(profile, classGuide, "bardic_inspiration", "Бардовское вдохновение", abilityUses("cha"), { restore: lvl >= 5 ? "short_rest" : "long_rest" }));
  if (id === "druid" && lvl >= 2) resources.push(makeLssClassResource(profile, classGuide, "wild_shape", "Дикий облик", 2, { restore: "short_rest" }));
  if (id === "monk" && lvl >= 2) resources.push(makeLssClassResource(profile, classGuide, "ki", "Ки", lvl, { restore: "short_rest" }));
  if (id === "sorcerer" && lvl >= 2) resources.push(makeLssClassResource(profile, classGuide, "sorcery_points", "Очки чародейства", lvl, { restore: "long_rest" }));
  if (id === "fighter" && lvl >= 2) resources.push(makeLssClassResource(profile, classGuide, "action_surge", "Всплеск действий", lvl >= 17 ? 2 : 1, { restore: "short_rest" }));
  if (id === "fighter" && lvl >= 1) resources.push(makeLssClassResource(profile, classGuide, "second_wind", "Второе дыхание", 1, { restore: "short_rest", formula: `1d10+${lvl}` }));
  if (id === "cleric" && lvl >= 2) resources.push(makeLssClassResource(profile, classGuide, "channel_divinity", "Божественный канал", lvl >= 18 ? 3 : (lvl >= 6 ? 2 : 1), { restore: "short_rest", shared_pool: "channel_divinity" }));
  if (id === "paladin" && lvl >= 1) {
    resources.push(makeLssClassResource(profile, classGuide, "lay_on_hands", "Наложение рук", lvl * 5, { restore: "long_rest" }));
    resources.push(makeLssClassResource(profile, classGuide, "divine_sense", "Божественное чувство", abilityUses("cha") + 1, { restore: "long_rest" }));
    if (lvl >= 3) resources.push(makeLssClassResource(profile, classGuide, "channel_divinity", "Божественный канал паладина", 1, { restore: "short_rest", shared_pool: "paladin_channel_divinity" }));
  }
  if (id === "rogue" && lvl >= 1) resources.push(makeLssClassResource(profile, classGuide, "sneak_attack", "Скрытая атака", 0, { formula: `${Math.ceil(lvl / 2)}d6`, once_per: "turn" }));
  if (id === "wizard" && lvl >= 1) resources.push(makeLssClassResource(profile, classGuide, "arcane_recovery", "Магическое восстановление", 1, { restore: "long_rest", formula: `уровни ячеек ≤ ${Math.ceil(lvl / 2)}` }));

  const subclassId = normalizeGuideLookup(subclassGuide?.id || subclassGuide?.label || "");
  if (id === "cleric" && /domen voyny|домен войны|war domain/.test(subclassId) && lvl >= 1) {
    resources.push(makeLssClassResource(profile, classGuide, "war_priest", "Военный жрец", abilityUses("wis"), { restore: "long_rest", activation: "bonus_action" }));
  }
  if (id === "cleric" && /domen buri|домен бури|tempest/.test(subclassId) && lvl >= 1) {
    resources.push(makeLssClassResource(profile, classGuide, "wrath_of_the_storm", "Гнев бури", abilityUses("wis"), { restore: "long_rest", activation: "reaction" }));
  }
  return resources;
}

function deriveLssProgressionResources(classRows, profile) {
  return normalizeArray(classRows).flatMap((row) => deriveLssClassResources(row.guide, row.level, profile, row.subclassGuide));
}


function buildLssImportAudit(profile, rawProfile, compiled) {
  const rows = [];
  const push = (status, key, title, detail = "", options = {}) => rows.push({
    status, key, title, detail,
    blocking: Boolean(options.blocking),
    repairable: Boolean(options.repairable),
  });
  const level = compiled.identity.level;
  const classGuide = compiled.sources.class;
  const raceGuide = compiled.sources.race;
  const subclassGuide = compiled.sources.subclass;
  const subraceGuide = compiled.sources.subrace;
  const contract = compiled.rules_contract || {};

  push(contract.loaded && contract.classes && contract.races ? "ok" : "error", "rules-contract", "Связка распарсенных данных",
    contract.loaded
      ? `${contract.classes} классов • ${contract.races} рас • ${contract.subraces} вариантов • ${contract.feats} черт • ${contract.spells} заклинаний • ${contract.items} предметов`
      : "lss_constructor_rules.json не загружен; конструктор работает на fallback",
    { blocking: !contract.loaded });

  push(classGuide?.id ? "ok" : "error", "class", "Класс",
    classGuide?.id ? `${classGuide.label} найден в rules` : "Класс не сопоставлен с rules",
    { blocking: !classGuide?.id });

  const multiclassContract = compiled.multiclass_contract || {};
  const classLevels = normalizeArray(compiled.progression?.class_levels || []);
  if (multiclassContract.enabled) {
    const invalidTotal = Number(multiclassContract.total_level || 0) < 1 || Number(multiclassContract.total_level || 0) > 20;
    const hasUnknown = normalizeArray(multiclassContract.unknown_rows).length > 0;
    const hasDuplicates = normalizeArray(multiclassContract.duplicate_class_ids).length > 0;
    push(invalidTotal || hasUnknown || hasDuplicates || multiclassContract.level_mismatch ? "warning" : "ok", "multiclass-structure", "Схема мультикласса",
      `${classLevels.map((row) => `${row.class_name} ${row.level}`).join(" / ")} • всего ${multiclassContract.total_level}/20${multiclassContract.level_mismatch ? ` • поле уровня было ${multiclassContract.sheet_level}` : ""}${hasDuplicates ? " • дубликаты классов объединены" : ""}${hasUnknown ? ` • не найдено: ${multiclassContract.unknown_rows.join(", ")}` : ""}`,
      { blocking: Boolean(invalidTotal || hasUnknown || hasDuplicates || multiclassContract.level_mismatch), repairable: Boolean(multiclassContract.level_mismatch || hasDuplicates) });
    const failedRequirements = classLevels.filter((row) => row.requirement && !row.requirement.ok);
    push(failedRequirements.length ? "warning" : "ok", "multiclass-requirements", "Требования мультикласса",
      failedRequirements.length ? failedRequirements.map((row) => `${row.class_name}: ${row.requirement.text}`).join(" • ") : "характеристики подходят для всех выбранных классов",
      { blocking: Boolean(failedRequirements.length) });
    const badSubclasses = classLevels.filter((row) => row.subclass_name && (!row.subclass_id || row.level < Number(row.subclass_unlock_level || 1)));
    if (badSubclasses.length) push("warning", "multiclass-subclasses", "Подклассы мультикласса", badSubclasses.map((row) => `${row.class_name}: ${row.subclass_name || "не выбран"} (доступ с ${row.subclass_unlock_level})`).join(" • "), { blocking: true });
  }

  const raceUnknown = Boolean(compiled.identity.race && !raceGuide?.id);
  push(raceGuide?.id ? "ok" : (compiled.identity.race ? "warning" : "error"), "race", "Раса",
    raceGuide?.id ? `${raceGuide.label} найдена в rules` : (compiled.identity.race ? "Домашняя/неизвестная раса: нужен ручной контракт механики" : "Раса не выбрана"),
    { blocking: raceUnknown || !compiled.identity.race });

  const raceUnassigned = toNumber(compiled.sources?.selection_contract?.race_unassigned_subrace_traits, 0);
  if (raceUnassigned) {
    push("warning", "race-parser-review", "Нераспределённые черты вариантов",
      `${raceUnassigned} фрагм. сохранено в audit и не применяется автоматически. Это защита от подмешивания чужой подрасы.`);
  }

  if (compiled.identity.subclass) {
    const unlocked = level >= Number(compiled.sources.subclass_unlock_level || 1);
    const valid = Boolean(subclassGuide?.id && unlocked);
    push(valid ? "ok" : "warning", "subclass", "Подкласс",
      subclassGuide?.id
        ? `${subclassGuide.label}${unlocked ? "" : ` открывается на ${compiled.sources.subclass_unlock_level} уровне`}`
        : "Домашний/неизвестный подкласс: нужен структурированный источник",
      { blocking: !valid });
  }
  if (compiled.identity.subrace) {
    const flags = normalizeArray(subraceGuide?.reviewFlags || []);
    const valid = Boolean(subraceGuide?.id && !flags.length);
    push(valid ? "ok" : "warning", "subrace", "Подраса",
      subraceGuide?.id ? `${subraceGuide.label}${flags.length ? ` • review: ${flags.join(", ")}` : ""}` : "Подраса не сопоставлена с выбранной расой",
      { blocking: !valid });
  }

  const expectedProf = getProficiencyBonusByLevel(level);
  const sheetProf = getSheetProficiencyBonus(profile);
  const effectiveProf = getProficiencyBonus(profile);
  push(sheetProf === expectedProf ? "ok" : "warning", "proficiency", "Бонус мастерства",
    `лист ${formatSigned(sheetProf)} • формулы ${formatSigned(effectiveProf)} • ожидается ${formatSigned(expectedProf)} на ${level} уровне`,
    { repairable: sheetProf !== expectedProf });

  const expectedSaves = normalizeArray(classGuide?.saves || []);
  const missingSaves = expectedSaves.filter((key) => !hasSaveProficiency(profile, key));
  push(missingSaves.length ? "warning" : "ok", "saves", "Спасброски класса",
    missingSaves.length ? `в листе не отмечены: ${formatStatList(missingSaves)}; compiled-профиль учитывает их по классу` : formatStatList(expectedSaves),
    { repairable: Boolean(missingSaves.length) });

  const bonusRecords = compiled.sources.ability_bonus_records || [];
  if (bonusRecords.length) {
    const trackedKeys = new Set([
      ...(Array.isArray(profile?.applied_source_keys) ? profile.applied_source_keys : []),
      ...(Array.isArray(profile?.applied_source_bonuses) ? profile.applied_source_bonuses.flatMap((item) => normalizeArray(item?.source_keys || item?.source_key)) : []),
      ...(Array.isArray(profile?.ability_improvements) ? profile.ability_improvements.map((item) => item?.source_key).filter(Boolean) : []),
    ].map(String));
    const untracked = bonusRecords.filter((record) => !trackedKeys.has(String(record.source_key || "")));
    push(untracked.length ? "warning" : "ok", "source-bonuses", "Бонусы расы/подрасы",
      untracked.length
        ? `не подтверждено применение: ${formatStatBonusMap(compiled.sources.expected_ability_bonuses)}; источники: ${untracked.map((record) => record.source_name).join(", ")}`
        : `${formatStatBonusMap(compiled.sources.expected_ability_bonuses)} • source keys сохранены`,
      { blocking: Boolean(untracked.length) });
  }

  const feats = normalizeArray(compiled.progression?.feats || []);
  const unresolvedFeats = feats.filter((feat) => !feat.resolved);
  const reviewFeats = feats.filter((feat) => feat.resolved && feat.review_required);
  if (feats.length) {
    push(unresolvedFeats.length || reviewFeats.length ? "warning" : "ok", "feats", "Черты",
      `${feats.length} выбрано • не найдено ${unresolvedFeats.length} • ручная проверка ${reviewFeats.length}`,
      { blocking: Boolean(unresolvedFeats.length) });
  }

  const badWeapons = compiled.combat.weapons.filter((weapon) => !weapon.formula_valid);
  push(compiled.combat.weapons.length ? (badWeapons.length ? "warning" : "ok") : "warning", "weapons", "Оружие",
    compiled.combat.weapons.length ? `${compiled.combat.weapons.length} шт.; не распознано формул: ${badWeapons.length}` : "структурированного оружия нет",
    { blocking: Boolean(badWeapons.length) });

  if (compiled.spellcasting.enabled) {
    const expectedContract = compiled.spellcasting.expected_slots || {};
    const expected = expectedContract.slots || [];
    const actual = compiled.spellcasting.actual_slots || {};
    const mismatches = expected.filter((slot) => Number(actual[String(slot.level)]?.total || 0) !== Number(slot.total || 0));
    const expectedPact = expectedContract.pact;
    const actualPact = compiled.spellcasting.actual_pact;
    const pactMismatch = Boolean(expectedPact && (Number(actualPact?.total || 0) !== Number(expectedPact.slots || 0) || Number(actualPact?.level || 0) !== Number(expectedPact.level || 0)));
    const detail = [
      expected.length ? `общие: ${expected.map((slot) => `${slot.level}:${slot.total}`).join(" • ")}` : "общие ячейки не требуются",
      expectedContract.caster_level ? `уровень заклинателя ${expectedContract.caster_level}` : "",
      expectedPact ? `договор: ${expectedPact.slots} яч. ${expectedPact.level} круга` : "",
      mismatches.length || pactMismatch ? "лист отличается" : "",
    ].filter(Boolean).join(" • ");
    push(mismatches.length || pactMismatch ? "warning" : "ok", "slots", "Ячейки заклинаний", detail,
      { blocking: Boolean(mismatches.length || pactMismatch), repairable: true });
  }

  const bridge = LSS_STATE.externalSpellBridge || {};
  if (Number(bridge.externalCount || 0) > 0) {
    const unresolved = Number(bridge.unresolvedIds?.length || 0);
    push(unresolved ? "warning" : "ok", "spell-ids", "ID заклинаний LSS",
      `карточек восстановлено: ${bridge.resolvedCount || 0}; точных ID не сопоставлено: ${unresolved} из ${bridge.externalCount || 0}`,
      { blocking: Boolean(unresolved) });
  }

  const structuredItems = compiled.items?.inventory?.length || 0;
  const equipmentText = compactText(unwrapValue(profile?.equipment, "")) || compactText(getRichTextPlainLines(profile?.text?.equipment?.value?.data || profile?.text?.equipment?.value || profile?.text?.equipment).join(" "));
  const itemWarnings = normalizeArray(compiled.items?.warnings || []);
  const reviewBlocked = toNumber(compiled.items?.review_blocked_count, 0);
  push(structuredItems ? (itemWarnings.length ? "warning" : "ok") : (equipmentText ? "warning" : "info"), "items", "Предметы и экипировка",
    structuredItems
      ? `${structuredItems} структурированных • экипировано ${compiled.items.equipped_count} • активно ${compiled.items.active_count} • parser-gate ${reviewBlocked}`
      : (equipmentText ? "есть только текст; он не меняет формулы" : "не заполнено"),
    { blocking: Boolean(reviewBlocked) });
  if (compiled.items?.ac?.calculated !== null) {
    const acMismatch = Number(compiled.items.ac.sheet) !== Number(compiled.items.ac.calculated);
    push(acMismatch ? "warning" : "ok", "item-ac", "КД от экипировки",
      `лист ${compiled.items.ac.sheet} • расчёт ${compiled.items.ac.calculated}${compiled.items.ac.authoritative ? " • источник применён" : " • требуется подтверждение"}`,
      { blocking: Boolean(acMismatch && compiled.items.ac.authoritative), repairable: Boolean(acMismatch && !compiled.items.ac.authoritative) });
  }
  if (compiled.items?.attuned_count > 3) push("error", "attunement", "Настройка предметов", `${compiled.items.attuned_count}/3`, { blocking: true });

  const sourceEffects = compiled.combat?.source_effects || {};
  if (sourceEffects.gm_confirm?.length) {
    push("warning", "source-effects-review", "Эффекты требуют решения GM",
      `${sourceEffects.gm_confirm.length} эффект(ов) распознано, но не включено в авторасчёт`);
  }

  if (compiled.conditions.length) push("warning", "conditions", "Активные состояния", compiled.conditions.join(", "));

  const outerEdition = compactText(rawProfile?.edition || profile?.exportMeta?.edition || "");
  const spellEdition = compactText(rawProfile?.spells?.edition || profile?.spellsMeta?.edition || "");
  if (outerEdition && spellEdition && outerEdition !== spellEdition) {
    push("warning", "edition", "Редакция правил", `лист ${outerEdition}, заклинания ${spellEdition}`, { blocking: true });
  }

  if (compiled.combat?.resources?.length) {
    push("ok", "class-resources", "Классовые ресурсы", compiled.combat.resources.map((resource) => `${resource.source_class_name}: ${resource.label} ${resource.total || resource.formula || "—"}`).join(" • "));
  }

  if (level === 5) {
    push("ok", "level5", "Контроль уровня 5",
      `мастерство ${formatSigned(effectiveProf)} • классовых фич ${compiled.progression.class_features.length} • фич подкласса ${compiled.progression.subclass_features.length} • атак за действие ${compiled.combat.extra_attack_count}`);
  }

  const counts = rows.reduce((acc, row) => {
    acc[row.status] = (acc[row.status] || 0) + 1;
    return acc;
  }, {});
  const blockingKeys = rows.filter((row) => row.blocking).map((row) => row.key);
  const repairableKeys = rows.filter((row) => row.repairable).map((row) => row.key);
  return {
    version: LSS_MODULE_VERSION,
    generated_at: new Date().toISOString(),
    rows,
    counts,
    blocking_keys: Array.from(new Set(blockingKeys)),
    repairable_keys: Array.from(new Set(repairableKeys)),
    ready_for_combat: !(counts.error || 0) && blockingKeys.length === 0,
    has_warnings: Boolean(counts.warning),
  };
}

function compileLssRuntimeProfile(profile, rawProfile = null) {
  if (!profile || typeof profile !== "object") return null;
  const info = profile.info || {};
  const classContract = getLssClassProgressionContract(profile);
  const level = clampNumber(classContract.total_level || unwrapValue(info.level, 1), 1, 20, 1);
  const effectiveProfile = cloneData(profile);
  effectiveProfile.info = effectiveProfile.info || {};
  effectiveProfile.info.level = preserveValueNode(effectiveProfile.info.level, level, "level");
  effectiveProfile.proficiency = profile?.proficiency_override === true ? getSheetProficiencyBonus(profile) : getProficiencyBonusByLevel(level);

  const classRows = classContract.rows.map((entry, index) => {
    const guide = getLssClassGuideByAny(entry.class_id || entry.class_name);
    const subclassGuide = guide ? getLssSubclassGuide(guide.label, entry.subclass_name || entry.subclass_id) : null;
    const classFeatures = getLssProgressionFeatures(guide, entry.level);
    const subclassFeatures = getLssSubclassProgressionFeatures(subclassGuide, entry.level);
    return {
      ...entry,
      is_starting_class: index === 0,
      guide,
      subclassGuide,
      class_id: guide?.id || entry.class_id,
      class_name: guide?.label || entry.class_name,
      subclass_id: subclassGuide?.id || entry.subclass_id || "",
      subclass_name: subclassGuide?.label || entry.subclass_name || "",
      classFeatures,
      subclassFeatures,
      subclass_unlock_level: getSubclassUnlockLevel(guide?.id || entry.class_name),
      requirement: getLssMulticlassRequirementResult(effectiveProfile, entry),
      multiclass_granted_proficiencies: guide?.raw?.multiclass?.granted_proficiencies || getLssRules()?.rules?.multiclass_granted_proficiencies?.[guide?.id] || {},
    };
  });
  const startingRow = classRows[0] || null;
  const classGuide = startingRow?.guide || getLssClassGuide(unwrapValue(info.charClass, ""));
  const subclassGuide = startingRow?.subclassGuide || getLssSubclassGuide(unwrapValue(info.charClass, ""), unwrapValue(info.charSubclass, ""));
  const raceName = compactText(unwrapValue(info.race, ""));
  const subraceName = compactText(unwrapValue(info.subrace, ""));
  const backgroundName = compactText(unwrapValue(info.background, ""));
  const raceGuide = getLssRaceGuide(raceName);
  const subraceGuide = getLssSubraceGuide(raceName, subraceName);
  const backgroundGuide = getLssBackgroundGuide(backgroundName);
  const sourceBonuses = getLssSafeSourceBonusMap(effectiveProfile);
  const allClassFeatures = classRows.flatMap((row) => row.classFeatures);
  const allSubclassFeatures = classRows.flatMap((row) => row.subclassFeatures);
  const attacksPerAction = getLssProgressionAttacksPerAction(classRows);
  const sourceEffects = compileLssProgressionSourceEffectContract(effectiveProfile, classRows, { raceGuide, subraceGuide, backgroundGuide });
  const rulesContract = getLssRulesDataContractSnapshot();
  const itemCompilation = compileLssItemSources(effectiveProfile);
  const weapons = compileLssWeapons(effectiveProfile, itemCompilation);
  const expectedSlots = getExpectedSpellSlotsForProgression(classContract);
  const actualSlots = getActualLssSlotMap(effectiveProfile);
  const actualPact = getActualLssPactSlot(effectiveProfile);
  const spellcastingClasses = classRows.filter((row) => getLssCasterKind(row) !== "none").map((row) => {
    const ability = row.guide?.spellAbility || row.guide?.raw?.spellcasting?.ability || "";
    const modifier = ability ? getStatModifier(effectiveProfile, ability) : 0;
    return {
      class_id: row.class_id,
      class_name: row.class_name,
      class_level: row.level,
      subclass_id: row.subclass_id,
      subclass_name: row.subclass_name,
      type: row.guide?.spellType || row.guide?.raw?.spellcasting?.type || getLssCasterKind(row),
      caster_kind: getLssCasterKind(row),
      ability,
      modifier,
      attack_bonus: ability ? modifier + getProficiencyBonusByLevel(level) : null,
      save_dc: ability ? 8 + modifier + getProficiencyBonusByLevel(level) : null,
      max_spell_level: getSpellMaxLevelForClass(row.guide, row.level),
      spell_list_id: row.guide?.spellListId || row.guide?.raw?.spellcasting?.spell_list_id || "",
    };
  });
  const primarySpellcasting = spellcastingClasses.find((row) => row.class_id === startingRow?.class_id) || spellcastingClasses[0] || null;
  const hitDice = classRows.map((row) => ({
    class_id: row.class_id,
    class_name: row.class_name,
    die: `d${row.guide?.hitDie || 8}`,
    total: row.level,
    current: row.level,
  }));
  const resources = deriveLssProgressionResources(classRows, effectiveProfile);
  const classLabel = classRows.length > 1 ? classRows.map((row) => `${row.class_name} ${row.level}`).join(" / ") : (startingRow?.class_name || compactText(unwrapValue(info.charClass, "")));
  const subclassLabel = classRows.map((row) => row.subclass_name).filter(Boolean).join(" / ");

  const compiled = {
    version: LSS_MODULE_VERSION,
    generated_at: new Date().toISOString(),
    identity: {
      name: getProfileName(effectiveProfile),
      level,
      class_name: classLabel,
      class_id: startingRow?.class_id || classGuide?.id || "",
      primary_class_name: startingRow?.class_name || classGuide?.label || "",
      subclass: subclassLabel || compactText(unwrapValue(info.charSubclass, "")),
      primary_subclass: startingRow?.subclass_name || "",
      classes: classRows.map((row) => ({
        class_id: row.class_id,
        class_name: row.class_name,
        level: row.level,
        subclass_id: row.subclass_id,
        subclass_name: row.subclass_name,
        is_starting_class: row.is_starting_class,
      })),
      race: raceName,
      subrace: subraceName,
      background: backgroundName,
      size: normalizeSize(unwrapValue(info.size, raceGuide?.size || "medium")),
      portrait: effectiveProfile?.portrait || effectiveProfile?.avatar?.webp || effectiveProfile?.avatar?.jpeg || effectiveProfile?.__lssRoot?.avatar?.webp || effectiveProfile?.__lssRoot?.avatar?.jpeg || "",
    },
    sources: {
      class: classGuide ? { id: classGuide.id, label: classGuide.label, source: classGuide.source, saves: normalizeArray(classGuide.saves || []) } : null,
      classes: classRows.map((row) => ({
        id: row.class_id,
        label: row.class_name,
        level: row.level,
        source: row.guide?.source || "",
        saves: row.is_starting_class ? normalizeArray(row.guide?.saves || []) : [],
        multiclass_granted_proficiencies: row.is_starting_class ? {} : row.multiclass_granted_proficiencies,
      })),
      subclass: subclassGuide ? { id: subclassGuide.id, label: subclassGuide.label, source: subclassGuide.source, reviewFlags: normalizeArray(subclassGuide.reviewFlags || []) } : null,
      subclasses: classRows.filter((row) => row.subclass_name).map((row) => ({ id: row.subclass_id, label: row.subclass_name, class_id: row.class_id, class_level: row.level, source: row.subclassGuide?.source || "", reviewFlags: normalizeArray(row.subclassGuide?.reviewFlags || []) })),
      race: raceGuide ? { id: raceGuide.id, label: raceGuide.label, source: raceGuide.source } : null,
      subrace: subraceGuide ? { id: subraceGuide.id, label: subraceGuide.label, source: subraceGuide.source, reviewFlags: normalizeArray(subraceGuide.reviewFlags || []) } : null,
      background: backgroundGuide ? { id: backgroundGuide.id, label: backgroundGuide.label, source: backgroundGuide.source } : null,
      subclass_unlock_level: startingRow?.subclass_unlock_level || getSubclassUnlockLevel(classGuide?.id || ""),
      expected_ability_bonuses: sourceBonuses.total,
      ability_bonus_records: sourceBonuses.records,
      selection_contract: {
        race_review_flags: normalizeArray(raceGuide?.raw?.review_flags || raceGuide?.reviewFlags || []),
        race_unassigned_subrace_traits: normalizeArray(raceGuide?.raw?.subrace_unassigned_traits || []).length,
        subrace_review_flags: normalizeArray(subraceGuide?.reviewFlags || subraceGuide?.raw?.review_flags || []),
        subclass_status: subclassGuide?.raw?.status || "",
      },
    },
    progression: {
      total_level: level,
      multiclass_enabled: classContract.enabled,
      class_progression_source: classContract.source,
      class_levels: classRows.map((row) => ({
        class_id: row.class_id,
        class_name: row.class_name,
        level: row.level,
        subclass_id: row.subclass_id,
        subclass_name: row.subclass_name,
        is_starting_class: row.is_starting_class,
        requirement: row.requirement,
        subclass_unlock_level: row.subclass_unlock_level,
      })),
      proficiency_bonus: getProficiencyBonusByLevel(level),
      proficiency_bonus_sheet: getSheetProficiencyBonus(effectiveProfile),
      hit_dice: hitDice,
      class_features: allClassFeatures,
      subclass_features: allSubclassFeatures,
      features_by_class: classRows.map((row) => ({ class_id: row.class_id, class_name: row.class_name, level: row.level, features: row.classFeatures, subclass_features: row.subclassFeatures })),
      feats: sourceEffects.feats,
      asi_or_feat_levels: classRows.flatMap((row) => getAsiMilestoneLevels(row.guide).filter((value) => value <= row.level).map((value) => ({ class_id: row.class_id, class_name: row.class_name, class_level: value }))),
    },
    derived: {
      hp_current: Math.max(0, toNumber(unwrapValue(effectiveProfile?.vitality?.["hp-current"], 0), 0)),
      hp_max: Math.max(1, toNumber(unwrapValue(effectiveProfile?.vitality?.["hp-max"], 1), 1)),
      ac: itemCompilation.ac.effective,
      ac_sheet: itemCompilation.ac.sheet,
      ac_equipment_calculated: itemCompilation.ac.calculated,
      ac_source_authoritative: itemCompilation.ac.authoritative,
      speed: Math.max(0, toNumber(unwrapValue(effectiveProfile?.vitality?.speed, raceGuide?.speed || 30), raceGuide?.speed || 30)),
      initiative: getInitiativeModifier(effectiveProfile),
      spell_attack: primarySpellcasting?.attack_bonus ?? null,
      spell_save_dc: primarySpellcasting?.save_dc ?? null,
      abilities: Object.fromEntries(STAT_DEFS.map(({ key }) => [key, {
        score: getStatScore(effectiveProfile, key),
        modifier: getStatModifier(effectiveProfile, key),
        save: getLssCompiledSaveModifier(effectiveProfile, key, classGuide),
        save_sheet: getSaveModifier(effectiveProfile, key),
        save_proficient: getLssCompiledSaveProficiency(effectiveProfile, key, classGuide),
        save_proficient_sheet: hasSaveProficiency(effectiveProfile, key),
      }])),
    },
    combat: {
      weapons,
      extra_attack_count: attacksPerAction,
      resources,
      source_effects: sourceEffects,
      item_actions: itemCompilation.actions,
      item_passives: itemCompilation.passives,
    },
    items: itemCompilation,
    spellcasting: {
      enabled: Boolean(spellcastingClasses.length),
      ability: primarySpellcasting?.ability || getSpellcastingAbilityCode(effectiveProfile),
      type: classRows.length > 1 ? "multiclass" : (primarySpellcasting?.type || "none"),
      classes: spellcastingClasses,
      expected_slots: expectedSlots,
      actual_slots: actualSlots,
      actual_pact: actualPact,
      prepared_ids: getPreparedSpellIds(effectiveProfile),
      book_ids: getBookSpellIds(effectiveProfile),
      cards: getSpellCardsExpanded(effectiveProfile).map(normalizeSpellCard),
    },
    multiclass_contract: classContract,
    conditions: normalizeLssConditionList(effectiveProfile),
    rules_contract: rulesContract,
  };
  compiled.audit = buildLssImportAudit(effectiveProfile, rawProfile || effectiveProfile?.__lssRoot || null, compiled);
  return compiled;
}

function hydrateLssCompiledProfile(profile, rawProfile = null) {
  if (!profile || typeof profile !== "object") return profile;
  profile.__lssCompiled = compileLssRuntimeProfile(profile, rawProfile);
  profile.__lssImportAudit = profile.__lssCompiled?.audit || null;
  LSS_STATE.lastCompileReport = profile.__lssImportAudit;
  return profile;
}

function applyProgressionSlots(profile,expectedSlots) {
  profile.spells = profile.spells && typeof profile.spells === "object" ? profile.spells : {};
  Object.keys(profile.spells).filter((key) => /^slots-\d+$/.test(key)).forEach((key) => {
    const slotLevel = Number(key.replace("slots-", ""));
    if (!expectedSlots.slots.some((slot) => slot.level === slotLevel)) delete profile.spells[key];
  });
  expectedSlots.slots.forEach((slot) => {
    const key = `slots-${slot.level}`;
    const oldFilled = toNumber(profile.spells[key]?.filled, 0);
    profile.spells[key] = {
      ...(profile.spells[key] || {}),
      value: slot.total,
      filled: Math.min(slot.total, Math.max(0, oldFilled)),
    };
  });
  if (expectedSlots.pact) {
    const oldPact = profile.spellsPact && typeof profile.spellsPact === "object" ? profile.spellsPact : {};
    profile.spellsPact = {
      ...oldPact,
      value: expectedSlots.pact.slots,
      total: expectedSlots.pact.slots,
      slots: expectedSlots.pact.slots,
      level: expectedSlots.pact.level,
      filled: Math.min(expectedSlots.pact.slots, Math.max(0, toNumber(oldPact.filled ?? oldPact.used, 0))),
    };
  } else {
    profile.spellsPact = {};
  }
}

function repairLssDeterministicRules() {
  if (!LSS_STATE.profile) return;
  const profile = cloneData(LSS_STATE.profile);
  const classContract = getLssClassProgressionContract(profile);
  const level = clampNumber(classContract.total_level || unwrapValue(profile?.info?.level, 1), 1, 20, 1);
  const starting = classContract.rows[0];
  const classGuide = getLssClassGuideByAny(starting?.class_id || starting?.class_name || unwrapValue(profile?.info?.charClass, ""));
  if (!classGuide) {
    showToast("Сначала сопоставь стартовый класс с rules JSON");
    return;
  }
  profile.proficiency = getProficiencyBonusByLevel(level);
  profile.proficiency_override = false;
  profile.info = profile.info || {};
  profile.info.level = preserveValueNode(profile.info.level, level, "level");
  profile.class_progression = classContract.rows.map((row, index) => ({ ...row, is_starting_class: index === 0 }));
  applyClassGuideToProfile(profile, { source: "deterministic-repair" });
  const expectedSlots = getExpectedSpellSlotsForProgression(classContract);
  applyProgressionSlots(profile,expectedSlots);
  profile.__lssDeterministicRepair = {
    version: LSS_MODULE_VERSION,
    repaired_at: new Date().toISOString(),
    level,
    class_id: classGuide.id,
    class_progression: classContract.rows,
    expected_slots: expectedSlots,
  };
  setLssData(profile, { persistLocal: true, source: "manual" });
  renderLSS();
  showToast("Исправлены общий уровень, мастерство, стартовые спасы, общие ячейки и Магия договора");
}

function renderLssImportAuditPanel(profile) {
  const compiled = profile?.__lssCompiled || compileLssRuntimeProfile(profile, profile?.__lssRoot || null);
  const audit = compiled?.audit;
  if (!audit) return "";
  const counts = audit.counts || {};
  const blocked = !audit.ready_for_combat;
  const statusLabel = blocked ? `До боя исправьте ошибки (${audit.blocking_keys?.length || 0})` : (counts.warning ? "Готов, но нужна проверка" : "Профиль собран");
  const statusColor = blocked ? "rgba(232,95,95,.22)" : (counts.warning ? "rgba(228,176,75,.18)" : "rgba(91,190,145,.18)");
  const statusIcon = blocked ? "×" : (counts.warning ? "!" : "✓");
  const level5 = compiled.identity.level === 5;
  return `
    <details class="cabinet-block lss-sheet-check" style="padding:12px; background:${statusColor};" ${counts.error || level5 ? "open" : ""}>
      <summary style="cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:10px; list-style:none;">
        <span style="font-weight:900;">${statusIcon} Проверка листа</span>
        <span class="meta-item">${escapeHtml(statusLabel)}</span>
      </summary>
      <div class="muted" style="font-size:12px; margin-top:8px;">LSS не меняет лист молча: раса, класс и экипировка собираются как источники; спорная КД и неструктурированные свойства требуют подтверждения.</div>
      <div style="display:grid; gap:7px; margin-top:10px;">
        ${audit.rows.map((row) => {
          const icon = row.status === "ok" ? "✓" : row.status === "error" ? "×" : row.status === "warning" ? "!" : "•";
          return `<div class="lss-inline-row" style="padding:8px 10px; align-items:flex-start;"><span style="font-weight:900; min-width:18px;">${icon}</span><span style="min-width:0; flex:1;"><strong>${escapeHtml(row.title)}</strong><span class="muted" style="display:block; font-size:12px; margin-top:2px;">${escapeHtml(row.detail || "")}</span></span></div>`;
        }).join("")}
      </div>
      ${audit.repairable_keys?.length ? `<div style="margin-top:10px;"><button class="btn btn-secondary" type="button" id="lssRepairDeterministicRulesBtn">Исправить детерминированные поля</button><span class="muted" style="font-size:12px; margin-left:8px;">Не трогает расовые бонусы, homebrew и спорные предметы.</span></div>` : ""}
      <div class="trader-meta" style="margin-top:10px; gap:6px;">
        <span class="meta-item">Уровень ${escapeHtml(String(compiled.identity.level))}</span>
        <span class="meta-item">Фичи класса ${escapeHtml(String(compiled.progression.class_features.length))}</span>
        <span class="meta-item">Фичи подкласса ${escapeHtml(String(compiled.progression.subclass_features.length))}</span>
        <span class="meta-item">Оружие ${escapeHtml(String(compiled.combat.weapons.length))}</span>
        <span class="meta-item">Атак за действие ${escapeHtml(String(compiled.combat.extra_attack_count))}</span>
      </div>
    </details>
  `;
}

// ------------------------------------------------------------
// 🔄 NORMALIZATION
// ------------------------------------------------------------
function extractOriginalLssSpellMeta(rawProfile) {
  if (!rawProfile || typeof rawProfile !== "object") return {};
  const roots = [
    rawProfile.spellsMeta,
    rawProfile.spells,
    rawProfile.__lssRoot?.spells,
  ];
  if (typeof rawProfile.data === "string") roots.unshift(rawProfile.spells);
  const result = {};
  roots.forEach((root) => {
    if (!root || typeof root !== "object" || Array.isArray(root)) return;
    if (Array.isArray(root.prepared)) result.prepared = Array.from(new Set([...(result.prepared || []), ...root.prepared.map(String)]));
    if (Array.isArray(root.book)) result.book = Array.from(new Set([...(result.book || []), ...root.book.map(String)]));
    if (root.mode && !result.mode) result.mode = root.mode;
    if (root.edition && !result.edition) result.edition = root.edition;
    if (Array.isArray(root.cards)) result.cards = root.cards;
    if (Array.isArray(root.preparedExpanded)) result.preparedExpanded = root.preparedExpanded;
    if (Array.isArray(root.bookExpanded)) result.bookExpanded = root.bookExpanded;
  });
  return result;
}

function mergeOriginalLssSpellMeta(profile, rawProfile) {
  if (!profile || typeof profile !== "object") return profile;
  const extracted = extractOriginalLssSpellMeta(rawProfile);
  profile.spellsMeta = { ...(profile.spellsMeta || {}), ...extracted };
  return profile;
}

function normalizeProfile(rawProfile) {
  if (!rawProfile || typeof rawProfile !== "object") return null;

  if (rawProfile.info && rawProfile.stats && rawProfile.vitality) {
    return {
      ...rawProfile,
      spellsMeta: rawProfile.spellsMeta || rawProfile.spells || {},
      __lssRoot: rawProfile.__lssRoot || rawProfile,
    };
  }

  if (rawProfile.profile && typeof rawProfile.profile === "object") {
    return normalizeProfile(rawProfile.profile);
  }

  if (typeof rawProfile.data === "string") {
    const parsed = tryParseJson(rawProfile.data);
    if (parsed && typeof parsed === "object") {
      return {
        ...parsed,
        spellsMeta: { ...(parsed.spellsMeta || {}), ...extractOriginalLssSpellMeta(rawProfile) },
        exportMeta: {
          tags: rawProfile.tags || [],
          edition: rawProfile.edition || "",
        },
        __lssRoot: rawProfile,
      };
    }
  }

  return {
    ...rawProfile,
    __lssRoot: rawProfile,
  };
}

// ------------------------------------------------------------
// 📡 LOAD PROFILE
// ------------------------------------------------------------
async function tryLoadFromApi() {
  const urls = [
    "/player/profile",
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: getHeaders() });
      if (!res.ok) continue;

      const data = await res.json();
      if (!data) continue;

      const profilePayload = data.profile || data.character || data.lss || data;
      const lssBlock = profilePayload?.data?.lss || profilePayload?.data?.lss_profile || null;
      if (lssBlock && typeof lssBlock === "object") {
        const next = cloneData(lssBlock);
        const characterId = Number(profilePayload?.character_id || profilePayload?.id || 0);
        if (Number.isFinite(characterId) && characterId > 0) {
          next.__dndTraderCharacterId = characterId;
          next.character_id = characterId;
          LSS_STATE.selectedCharacterId = String(characterId);
        }
        return next;
      }

      return profilePayload;
    } catch (_) {}
  }

  return null;
}

function tryLoadFromWindow() {
  const candidates = [
    window.__LSS_EXPORT__,
    window.__lssExport,
    window.__PLAYER_LSS__,
    window.__playerLss,
    window.__CHARACTER_EXPORT__,
    window.__characterExport,
  ];

  for (const candidate of candidates) {
    if (candidate) return candidate;
  }

  return null;
}

function tryLoadFromLocal() {
  return loadLocalLssRaw();
}

export async function loadLSS() {
  await ensureLssConstructorRulesLoaded();
  await ensureLssParsedSpellCatalogLoaded();
  await ensureLssFeatRulesLoaded();
  await loadLssCharacterPool();

  let raw = tryLoadFromLocal();
  let source = raw ? "local" : "empty";

  if (!raw) {
    raw = await tryLoadFromApi();
    source = "api";
  }

  if (!raw) {
    raw = tryLoadFromWindow();
    source = "window";
  }

  if (!raw) {
    LSS_STATE.raw = null;
    LSS_STATE.profile = null;
    LSS_STATE.source = "empty";
    return;
  }

  const profile = hydrateLssCompiledProfile(hydrateOriginalLssSpellExport(mergeOriginalLssSpellMeta(normalizeProfile(raw), raw)), raw);
  const characterId = getProfileCharacterId(profile);
  if (characterId) LSS_STATE.selectedCharacterId = String(characterId);

  LSS_STATE.raw = raw;
  LSS_STATE.profile = profile;
  LSS_STATE.source = source;
}

// ------------------------------------------------------------
// 🛠 EDIT HELPERS
// ------------------------------------------------------------
function ensureEditableProfileBase() {
  const profile = cloneData(LSS_STATE.profile || {});
  if (!profile.info) profile.info = {};
  if (!profile.subInfo) profile.subInfo = {};
  if (!profile.vitality) profile.vitality = {};
  if (!profile.stats) profile.stats = {};
  if (!profile.saves) profile.saves = {};
  if (!profile.skills) profile.skills = {};
  if (!profile.spells) profile.spells = {};
  return profile;
}

function applyBasicFormToProfile(formData) {
  const profile = ensureEditableProfileBase();

  profile.name = safeText(formData.name, getProfileName(profile));
  setLssValue(profile, "info.name", profile.name, "name");
  setLssValue(profile, "info.charClass", safeText(formData.charClass, unwrapValue(getNested(profile, "info.charClass", ""))), "charClass");
  setLssValue(profile, "info.charSubclass", safeText(formData.charSubclass, unwrapValue(getNested(profile, "info.charSubclass", ""))), "charSubclass");
  setLssValue(profile, "info.subrace", safeText(formData.subrace, unwrapValue(getNested(profile, "info.subrace", ""))), "subrace");
  if (Object.hasOwn(formData, "draconicAncestry")) {
    const ancestry = Object.hasOwn(DRACONIC_ANCESTRIES, formData.draconicAncestry) ? formData.draconicAncestry : "";
    setLssValue(profile, "info.draconicAncestry", ancestry, "draconicAncestry");
  }
  setLssValue(profile, "info.level", Math.max(1, toNumber(formData.level, unwrapValue(getNested(profile, "info.level", 1)))), "level");
  setLssValue(profile, "info.background", safeText(formData.background, unwrapValue(getNested(profile, "info.background", ""))), "background");
  setLssValue(profile, "info.race", safeText(formData.race, unwrapValue(getNested(profile, "info.race", ""))), "race");
  setLssValue(profile, "info.alignment", normalizeAlignment(formData.alignment ?? unwrapValue(getNested(profile, "info.alignment", ""))), "alignment");
  setLssValue(profile, "info.size", normalizeSize(formData.size || unwrapValue(getNested(profile, "info.size", "medium"))), "size");
  setLssValue(profile, "info.experience", Math.max(0, toNumber(formData.experience, unwrapValue(getNested(profile, "info.experience", 0)))), "experience");
  setLssValue(profile, "info.statsMethod", normalizeStatsMethod(formData.statsMethod || unwrapValue(getNested(profile, "info.statsMethod", "manual"))), "statsMethod");
  setLssValue(profile, "info.multiclass", safeText(formData.multiclass, unwrapValue(getNested(profile, "info.multiclass", ""))), "multiclass");
  setLssValue(profile, "info.multiclassEnabled", Boolean(formData.multiclassEnabled), "multiclassEnabled");
  if (Array.isArray(formData.classProgression) && formData.classProgression.length) {
    profile.class_progression = formData.classProgression.map((row, index) => normalizeLssClassProgressionEntry({ ...row, is_starting_class: index === 0 }, index));
    const draftContract = getLssClassProgressionContract(profile);
    if (formData.multiclassEnabled && draftContract.rows.length) {
      const primary = draftContract.rows[0];
      setLssValue(profile, "info.level", clampNumber(draftContract.total_level, 1, 20, 1), "level");
      setLssValue(profile, "info.charClass", primary.class_name, "charClass");
      setLssValue(profile, "info.charSubclass", primary.subclass_name || "", "charSubclass");
      setLssValue(profile, "info.multiclass", draftContract.legacy_text, "multiclass");
    }
  }
  if (formData.hunterPrey !== undefined) {
    setLssValue(profile, "info.hunterPrey", formData.hunterPrey, "hunterPrey");
  }
  profile.ability_improvements = safeParseJsonArray(formData.abilityImprovements, Array.isArray(profile.ability_improvements) ? profile.ability_improvements : []);
  profile.feats = safeParseJsonArray(formData.feats, Array.isArray(profile.feats) ? profile.feats : []);

  setLssValue(profile, "subInfo.age", safeText(formData.age, unwrapValue(getNested(profile, "subInfo.age", ""))), "age");
  setLssValue(profile, "subInfo.height", safeText(formData.height, unwrapValue(getNested(profile, "subInfo.height", ""))), "height");
  setLssValue(profile, "subInfo.weight", safeText(formData.weight, unwrapValue(getNested(profile, "subInfo.weight", ""))), "weight");
  setLssValue(profile, "subInfo.eyes", safeText(formData.eyes, unwrapValue(getNested(profile, "subInfo.eyes", ""))), "eyes");
  setLssValue(profile, "subInfo.skin", safeText(formData.skin, unwrapValue(getNested(profile, "subInfo.skin", ""))), "skin");
  setLssValue(profile, "subInfo.hair", safeText(formData.hair, unwrapValue(getNested(profile, "subInfo.hair", ""))), "hair");

  profile.proficiency = Math.max(0, toNumber(formData.proficiency, profile.proficiency || 2));
  profile.vitality = profile.vitality || {};
  profile.vitality["hp-current"] = preserveValueNode(profile.vitality["hp-current"], Math.max(0, toNumber(formData.hpCurrent, unwrapValue(profile.vitality["hp-current"], 0))));
  profile.vitality["hp-max"] = preserveValueNode(profile.vitality["hp-max"], Math.max(1, toNumber(formData.hpMax, unwrapValue(profile.vitality["hp-max"], 1))));
  profile.vitality["hp-temp"] = preserveValueNode(profile.vitality["hp-temp"], Math.max(0, toNumber(formData.hpTemp, unwrapValue(profile.vitality["hp-temp"], 0))));
  profile.vitality["hit-die"] = preserveValueNode(profile.vitality["hit-die"], normalizeHitDie(formData.hitDie, getHitDieValue(profile)), "hit-die");
  profile.vitality["hp-dice-current"] = preserveValueNode(profile.vitality["hp-dice-current"], Math.max(0, toNumber(formData.hitDiceCurrent, unwrapValue(profile.vitality["hp-dice-current"], 0))), "hp-dice-current");
  profile.vitality["hp-mode"] = preserveValueNode(profile.vitality["hp-mode"], normalizeHpMode(formData.hpMode || unwrapValue(profile.vitality["hp-mode"], "manual")), "hp-mode");
  profile.vitality.ac = preserveValueNode(profile.vitality.ac, Math.max(0, toNumber(formData.ac, unwrapValue(profile.vitality.ac, 10))));
  profile.vitality.speed = preserveValueNode(profile.vitality.speed, Math.max(0, toNumber(formData.speed, unwrapValue(profile.vitality.speed, 30))));
  profile.vitality.initiative = preserveValueNode(profile.vitality.initiative, toNumber(formData.initiative, unwrapValue(profile.vitality.initiative, getDexInitiative(profile))));

  profile.stats = profile.stats || {};
  STAT_DEFS.forEach(({ key }) => {
    const score = Math.max(1, Math.min(30, toNumber(formData[`stat_${key}`], getNested(profile, `stats.${key}.score`, 10))));
    profile.stats[key] = { ...(profile.stats[key] || {}), name: key, score, modifier: statMod(score), check: statMod(score) };
  });

  if (formData.initiative === "" || formData.initiative === undefined || formData.initiativeAuto === "1") {
    profile.vitality.initiative = preserveValueNode(profile.vitality.initiative, getDexInitiative(profile));
  }

  profile.saves = profile.saves || {};
  STAT_DEFS.forEach(({ key }) => {
    profile.saves[key] = { ...(profile.saves[key] || {}), name: key, isProf: Boolean(formData.saves?.[key]), source: formData.saves?.[key] ? (profile.saves[key]?.source || "manual") : profile.saves[key]?.source };
  });

  profile.skills = profile.skills || {};
  Object.entries(SKILL_BASE_STATS).forEach(([skillKey, baseStat]) => {
    profile.skills[skillKey] = { ...(profile.skills[skillKey] || {}), baseStat, name: skillKey, isProf: formData.skills?.[skillKey] ? (profile.skills[skillKey]?.isProf === 2 ? 2 : 1) : 0, source: formData.skills?.[skillKey] ? (profile.skills[skillKey]?.source || "manual") : profile.skills[skillKey]?.source };
  });

  profile.coins = profile.coins || {};
  ["pp", "gp", "ep", "sp", "cp"].forEach((coin) => {
    profile.coins[coin] = preserveValueNode(profile.coins[coin], Math.max(0, toNumber(formData[`coin_${coin}`], unwrapValue(profile.coins[coin], 0))));
  });

  profile.portrait = safeText(formData.portrait, profile.portrait || "");
  for (const [key, value] of Object.entries(formData.sheetEntries || {})) {
    if (key.startsWith("custom-") || key === "traits" || key === "features" || profile.text?.[key] != null) {
      profile.text ??= {};
      profile.text[key] = { value };
      if (typeof profile[key] === "string") profile[key] = value;
    } else {
      profile[key] = value;
    }
  }

  applyClassGuideToProfile(profile, { source: "edit" });
  applySubclassGuideToProfile(profile, { source: "edit" });
  applyRaceGuideToProfile(profile, { source: "edit" });
  applySubraceGuideToProfile(profile, { source: "edit" });
  applyBackgroundGuideToProfile(profile, { source: "edit" });

  return profile;
}

function collectEditFormData() {
  const fields = [
    "name",
    "charClass",
    "charSubclass",
    "hunterPrey",
    "subrace",
    "draconicAncestry",
    "level",
    "background",
    "race",
    "alignment",
    "size",
    "experience",
    "statsMethod",
    "multiclass",
    "AppliedAsiRecords",
    "SelectedFeats",
    "age",
    "height",
    "weight",
    "eyes",
    "skin",
    "hair",
    "proficiency",
    "hpCurrent",
    "hpMax",
    "hpTemp",
    "hitDie",
    "hitDiceCurrent",
    "hpMode",
    "ac",
    "speed",
    "initiative",
    "initiativeAuto",
    "stat_str",
    "stat_dex",
    "stat_con",
    "stat_int",
    "stat_wis",
    "stat_cha",
    "coin_pp",
    "coin_gp",
    "coin_ep",
    "coin_sp",
    "coin_cp",
    "portrait",
  ];

  const result = { saves: {}, skills: {} };
  fields.forEach((key) => {
    result[key] = safeText(getSection(`lssEdit_${key}`)?.value, "");
  });
  result.sheetEntries = {};
  for (const field of document.querySelectorAll("#lssEditPanel [data-sheet-entry]")) {
    if (field.value !== field.defaultValue) result.sheetEntries[field.dataset.sheetEntry] = field.value;
  }
  result.multiclassEnabled = Boolean(getSection("lssEdit_multiclassEnabled")?.checked);
  result.classProgression = collectLssMulticlassRowsFromDom();
  result.multiclass = result.classProgression.map((row) => `${row.class_name}${row.subclass_name ? ` (${row.subclass_name})` : ""} ${row.level}`).join(" / ");
  result.abilityImprovements = getSection("lssEditAppliedAsiRecords")?.value || result.AppliedAsiRecords || "[]";
  result.feats = getSection("lssEditSelectedFeats")?.value || result.SelectedFeats || "[]";

  STAT_DEFS.forEach(({ key }) => {
    result.saves[key] = Boolean(getSection(`lssEdit_save_${key}`)?.checked);
  });

  Object.keys(SKILL_BASE_STATS).forEach((skillKey) => {
    result.skills[skillKey] = Boolean(getSection(`lssEdit_skill_${lssEditDomKey(skillKey)}`)?.checked);
  });

  return result;
}

function setPortraitFieldValue(value) {
  const input = getSection("lssEdit_portrait");
  if (input) input.value = value || "";
}

function savePortraitImmediately(portraitValue) {
  if (!LSS_STATE.profile) {
    showToast("Сначала загрузи LSS-данные");
    return;
  }

  const nextProfile = applyPortraitToProfile(LSS_STATE.profile, portraitValue || "");
  setLssData(nextProfile, { persistLocal: true, source: "manual" });
  LSS_STATE.editPanelOpen = true;
  renderLSS();
}

async function handlePortraitFile(file) {
  if (!file) return;

  if (!file.type?.startsWith("image/")) {
    showToast("Выбери файл изображения");
    return;
  }

  try {
    const dataUrl = await readFileAsDataUrl(file);
    savePortraitImmediately(dataUrl);
    showToast("Фото персонажа загружено");
  } catch (error) {
    console.error(error);
    showToast("Не удалось загрузить фото");
  }
}

// ------------------------------------------------------------
// 🎨 IMPORT / EDIT PANELS
// ------------------------------------------------------------
function getPrettyRawPreview() {
  if (!LSS_STATE.raw) return "";
  try {
    return JSON.stringify(LSS_STATE.raw, null, 2);
  } catch {
    return "";
  }
}


function sheetIcon(path) {
  return `<svg class="lss-sheet-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
}

function renderTopToolbar() {
  const sourceLabel = {
    empty: "пусто",
    local: "локально",
    api: "аккаунт",
    manual: "ручной ввод",
    window: "window",
  }[String(LSS_STATE.source || "empty").toLowerCase()] || String(LSS_STATE.source || "нет данных");

  const rulesLabel = getLssRulesStatusLabel();
  const characterPool = getLssCharacterPool();
  const hasProfile = Boolean(LSS_STATE.profile);

  return `
    <div class="cabinet-block lss-ref-topbar lss-ref-topbar-compact">
      <div class="lss-ref-brand">
        <div class="lss-ref-mark">✦</div>
        <div>
          <div class="lss-ref-title">Персонаж</div>
        </div>
      </div>

      <div class="lss-ref-top-actions">
        ${hasProfile ? `<button type="button" class="btn btn-primary" id="lssNewHero">＋ Создать<span> персонажа</span></button>` : ""}
        ${characterPool.length ? `<button type="button" class="btn btn-secondary" id="lssRosterBtn">Мои герои · ${characterPool.length}</button>
          <dialog id="lssRoster" aria-labelledby="lssRosterTitle">
            <form method="dialog"><strong id="lssRosterTitle">Мои персонажи</strong><button class="btn btn-secondary" aria-label="Закрыть">✕</button></form>
            ${characterPool.map((hero,index) => `<article>
              <div><strong>${escapeHtml(hero.name || "Без имени")}</strong>
              <small>${escapeHtml([hero.class_name, hero.race, "Ур. "+hero.level].filter(Boolean).join(" · "))}</small></div>
              ${hasProfile && Number(hero.id) === Number(LSS_STATE.profile.character_id || LSS_STATE.profile.__dndTraderCharacterId) ? "<b>Открыт</b>" : `<button type="button" class="btn btn-secondary" data-open-hero="${index}">Открыть</button>`}
              ${index ? `<button type="button" class="btn btn-danger" data-delete-hero="${index}">Удалить</button>` : "<small>Основной лист связан с инвентарём. Его можно переименовать.</small>"}
            </article>`).join("")}
            <p role="alert"></p>
          </dialog>` : ""}
        <button class="btn btn-primary" type="button" title="Загрузить JSON" aria-label="Загрузить JSON" id="lssToggleImportBtn">${sheetIcon("M2 19V5h7l3 3h10v11z M2 11h20")}<span>${LSS_STATE.importPanelOpen ? "Скрыть JSON" : "Загрузить"}</span></button>
        <button class="btn btn-secondary" type="button" id="lssToggleEditBtn">${sheetIcon("M4 16 17 3l4 4L8 20l-5 1z M14 6l4 4")}${LSS_STATE.editPanelOpen ? "К листу" : hasProfile ? "Изменить" : "Пустой лист"}</button>
        <button class="btn btn-secondary" type="button" title="Кубы" aria-label="Кубы" id="lssDiceToggleBtn" ${hasProfile ? "" : "disabled"}>${sheetIcon("M12 2 22 7v10l-10 5-10-5V7z M2 7l10 5 10-5 M12 12v10 M7 13v1 M17 13v1 M12 7h.1")}<span>${LSS_STATE.dicePanelOpen ? "Скрыть кубы" : "Кубы"}</span></button>
        ${hasProfile ? `<button class="btn btn-success" type="button" title="Сохранить" aria-label="Сохранить" id="lssSaveNowBtn">${sheetIcon("M3 3h14l4 4v14H3z M7 3v6h9V3 M7 21v-8h10v8")}<span> Сохранить</span></button>` : ""}
        <details class="lss-ref-sheet-options">
          <summary>Ещё</summary>
          ${hasProfile ? `<button class="btn btn-secondary" type="button" id="lssSaveAsNewBtn">Новая копия</button>
            <button class="btn btn-danger" type="button" id="lssClearDataBtn">Убрать локальную копию</button>` : ""}
          <div class="lss-ref-source-pill" title="${escapeHtml(LSS_STATE.constructorRulesSource || "")}">Источник: ${escapeHtml(sourceLabel)} • ${escapeHtml(rulesLabel)}</div>
        </details>
      </div>
    </div>
  `;
}

function renderImportPanel() {
  return `
    <div class="cabinet-block" id="lssImportPanel" style="${LSS_STATE.importPanelOpen ? "" : "display:none;"} margin-bottom:12px;">
      <h4 style="margin-bottom:10px;">Импорт LSS</h4>

      <div class="filter-group" style="margin-bottom:10px;">
        <label for="lssJsonTextarea">Вставь JSON экспорт LSS</label>
        <textarea
          id="lssJsonTextarea"
          rows="10"
          placeholder='Сюда можно вставить JSON целиком'
        >${escapeHtml(LSS_STATE.importPanelOpen ? getPrettyRawPreview() : "")}</textarea>
      </div>

      <div class="modal-actions" style="margin-top:10px; flex-wrap:wrap; gap:8px;">
        <button class="btn btn-success" type="button" id="lssApplyJsonBtn">Применить JSON</button>
        <button class="btn" type="button" id="lssOpenFileBtn">Загрузить JSON-файл</button>
        <input
          id="lssFileInput"
          type="file"
          accept=".json,application/json,text/plain"
          style="display:none;"
        />
      </div>

      <div class="muted" style="margin-top:10px;">
        Поддерживается экспорт LSS целиком. Сырые технические поля в пользовательском слое стараемся не показывать.
      </div>
    </div>
  `;
}


function renderLssSheetChecklist(profile) {
  if (!profile) return "";
  const info = profile.info || {};
  const vitality = profile.vitality || {};
  const checks = [];
  const add = (status, label, note) => checks.push({ status, label, note });
  const has = (value) => String(unwrapValue(value, "") || "").trim().length > 0;

  add(has(profile.name) ? "ok" : "bad", "Имя", has(profile.name) ? "есть" : "нужно назвать персонажа");
  add(has(info.charClass) ? "ok" : "bad", "Класс", has(info.charClass) ? "выбран" : "без класса конструктор не поймёт механику");
  add(has(info.race) ? "ok" : "warn", "Раса", has(info.race) ? "выбрана" : "можно заполнить позже");
  add(toNumber(unwrapValue(info.level, 0), 0) > 0 ? "ok" : "bad", "Уровень", `ур. ${Math.max(1, toNumber(unwrapValue(info.level, 1), 1))}`);
  add(toNumber(unwrapValue(vitality["hp-max"], 0), 0) > 0 ? "ok" : "bad", "Хиты", toNumber(unwrapValue(vitality["hp-max"], 0), 0) > 0 ? "есть максимум" : "нужен максимум хитов");
  add(toNumber(unwrapValue(vitality.ac, 0), 0) > 0 ? "ok" : "warn", "КД", toNumber(unwrapValue(vitality.ac, 0), 0) > 0 ? "есть" : "поставь базовую защиту");

  const guide = getLssClassGuide(unwrapValue(info.charClass, ""));
  if (guide) {
    const weakStats = (guide.primaryStats || []).filter((key) => getStatScore(profile, key) < 12);
    add(weakStats.length ? "warn" : "ok", "Характеристики", weakStats.length ? `низко: ${formatStatList(weakStats)}` : "в норме");
  } else {
    add("warn", "Проводник класса", "выбери класс из подсказки для автопомощи");
  }

  const icon = { ok: "✓", warn: "!", bad: "×" };
  const color = { ok: "#86efac", warn: "#facc15", bad: "#fb7185" };

  const ready = checks.filter(check => check.status === "ok").length;
  return `
    <details class="lss-constructor-checklist" ${ready < checks.length ? "open" : ""}>
      <summary>Проверка полей листа · ${ready} из ${checks.length}</summary>
      <div class="profile-grid">
        ${checks.map((check) => `
          <div class="meta-item" style="white-space:normal; display:flex; gap:8px; align-items:flex-start;">
            <span style="color:${color[check.status]}; font-weight:900;">${icon[check.status]}</span>
            <span><strong>${escapeHtml(check.label)}:</strong> ${escapeHtml(check.note)}</span>
          </div>
        `).join("")}
      </div>
    </details>
  `;
}


function getProficiencySourceLabel(source) {
  const map = { class: "класс", background: "предыстория", race: "раса", subrace: "подраса", manual: "вручную", import: "импорт", item: "предмет" };
  return map[String(source || "").toLowerCase()] || String(source || "вручную");
}

function getProficiencySourceIcon(source, checked = false) {
  const raw = String(source || (checked ? "manual" : "")).toLowerCase();
  const map = { class: "🎓", background: "📜", race: "🧬", subrace: "🧬", manual: "⚙", import: "📥", item: "🎒" };
  return map[raw] || (checked ? "⚙" : "");
}

function renderProficiencyChoice({ id, checked, label, hint = "", source = "", kind = "skill", modifier = null }) {
  const active = checked ? "btn-primary" : "btn-secondary";
  const sourceLabel = getProficiencySourceLabel(source || (checked ? "manual" : ""));
  const sourceIcon = getProficiencySourceIcon(source, checked);
  const modifierHtml = modifier !== null && modifier !== undefined
    ? `<strong class="lss-prof-mod" style="font-size:1rem; line-height:1; ${checked ? "color:#06151a;" : "color:var(--text,#e8eef2);"}">${escapeHtml(formatSigned(modifier))}</strong>`
    : "";
  const hintHtml = hint ? `<span class="lss-prof-hint" style="font-size:0.68rem; font-weight:900; opacity:.78; ${checked ? "color:rgba(6,21,26,.78);" : ""}">${escapeHtml(hint)}</span>` : "";
  const sourceHtml = sourceIcon ? `<span class="lss-prof-source" title="Источник: ${escapeHtml(sourceLabel)}" style="font-size:.82rem; line-height:1; opacity:.9; ${checked ? "color:rgba(6,21,26,.78);" : "color:var(--muted,#9fb0b8);"}">${escapeHtml(sourceIcon)}</span>` : "";

  return `
    <label class="lss-prof-choice btn ${active}" title="${escapeHtml(label)} • ${escapeHtml(sourceLabel || "клик = ручное владение")}" style="display:grid; grid-template-columns:auto minmax(0,1fr) auto; grid-template-areas:'mark name mod' 'mark meta mod'; column-gap:8px; row-gap:2px; align-items:center; justify-content:stretch; text-align:left; min-height:46px; white-space:normal; padding:8px 10px; overflow:visible; ${checked ? "color:#06151a; font-weight:900; text-shadow:none;" : ""}">
      <input id="${escapeHtml(id)}" type="checkbox" style="display:none;" ${checked ? "checked" : ""} data-lss-prof-kind="${escapeHtml(kind)}">
      <span style="grid-area:mark; font-size:1.05rem; min-width:16px; text-align:center;">${checked ? "✓" : "+"}</span>
      <span style="grid-area:name; min-width:0; white-space:normal; overflow:visible; text-overflow:clip; line-height:1.12;">${escapeHtml(label)}</span>
      <span style="grid-area:meta; min-width:0; display:flex; gap:6px; align-items:center; flex-wrap:wrap; line-height:1.05;">${hintHtml}${sourceHtml}</span>
      <span style="grid-area:mod; min-width:36px; text-align:right;">${modifierHtml}</span>
    </label>
  `;
}

function renderVitalsFormulaSummary(profile) {
  const hp = getHpFormulaPreview(profile);
  const ac = getAcFormulaPreview(profile);
  return `
    <div class="lss-editor-checks-block" style="margin:10px 0 12px;">
      <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Формулы боя</div>
      <div class="profile-grid" style="gap:8px;">
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>HP:</strong>&nbsp; ${escapeHtml(hp.text)}. Максимум сейчас: ${escapeHtml(String(hp.maxHp || "—"))}. Метод: ${escapeHtml(hp.modeLabel)}.</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>КБ:</strong>&nbsp; ${escapeHtml(ac.text)}</div>
      </div>
    </div>
  `;
}

function renderAbilityFormulaHint(profile) {
  const p = profile || {};
  const dexMod = getStatModifier(p, "dex");
  const pb = getProficiencyBonus(p);
  return `
    <div class="lss-editor-checks-block" style="margin:10px 0 12px;">
      <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Как считаются проверки</div>
      <div class="profile-grid" style="gap:8px;">
        <div class="meta-item" style="white-space:normal;"><strong>Инициатива:</strong> Ловкость ${escapeHtml(formatSigned(dexMod))}, можно править вручную.</div>
        <div class="meta-item" style="white-space:normal;"><strong>Навык:</strong> модификатор характеристики + ${escapeHtml(formatSigned(pb))} если есть владение.</div>
        <div class="meta-item" style="white-space:normal;"><strong>Спасбросок:</strong> модификатор характеристики + владение, если отмечено.</div>
      </div>
    </div>
  `;
}

const POINT_COSTS = [0,1,2,3,4,5,7,9];

function creationBonuses() {
  const result = {...LSS_STATE.quickAppliedAbilityBonusRecord?.bonuses};
  const records = JSON.parse(getSection("lssQuickAppliedAsiRecords")?.value || "[]");
  for (const record of records) {
    for (const [key, bonus] of Object.entries(record.bonuses || {})) {
      result[key] = Number(result[key] || 0) + Number(bonus);
    }
  }
  return result;
}

function creationScores() {
  const bonuses = creationBonuses();
  return STAT_DEFS.map(({key}) => {
    const field = getSection("lssQuickCreateStat_" + key);
    const total = Number(field.value);
    const bonus = Number(bonuses[key] || 0);
    const base = total - bonus;
    return {key,field,total,base,bonus,cost:POINT_COSTS[base-8]};
  });
}

function updateCreationStats() {
  const method = getSection("lssQuickCreateStatsMethod")?.value;
  const panel = getSection("lssPoints");
  if (!panel) return;
  const guide = getLssClassGuide(getSection("lssQuickCreateClass")?.value);
  const scores = creationScores();
  if (panel.offsetWidth) showRelatedSkills(scores);
  const buy = method === "point-buy";
  const remaining = 27 - scores.reduce((sum,row) => sum + row.cost,0);
  const valid = scores.map(s=>s.base).sort((a,b)=>b-a).join() === LSS_STANDARD_ARRAY.join();
  panel.textContent = buy ? (Number.isNaN(remaining) ? "База должна быть от 8 до 15" : remaining < 0 ? "Перерасход · " + (-remaining) : "Осталось " + remaining + " из 27")
    : method === "standard-array" ? (valid ? "Набор распределён" : "Распределите " + LSS_STANDARD_ARRAY.join(", "))
    : method === "roll-4d6" ? "Из четырёх кубиков складываем три лучших" : "Свои значения по договорённости с мастером";
  panel.classList.toggle("over",buy && !(remaining>=0));
  getSection("lssQuickApplyStatsBtn").hidden = !buy && method !== "standard-array";
  getSection("lssQuickRollStatsBtn").hidden = method !== "roll-4d6";
  getSection("lssPriority").textContent = guide?.primaryStats?.length
    ? guide.label + " · в приоритете " + guide.primaryStats.map(key=>STAT_LABELS[key]).join(", ") : "Выберите класс для рекомендаций";
  for (const {key,field,total,base,bonus,cost} of scores) {
    const box = field.closest(".lss-score");
    box.classList.toggle("priority",!!guide?.primaryStats?.includes(key));
    box.querySelector("strong").textContent = field.value ? formatSigned(statMod(total)) : "—";
    box.querySelector("small").textContent = [bonus ? "База " + base + " " + formatSigned(bonus) : "",buy ? "Цена · " + (cost ?? "—") : ""].filter(Boolean).join(" · ");
  }
}

function renderCreationStats(method) {
  return `<div class="lss-method">
    <select aria-label="Метод распределения" id="lssQuickCreateStatsMethod">${getStatsMethodOptionsHtml(method)}</select>
    <output id="lssPoints" aria-live="polite"></output>
    <button class="btn btn-secondary" type="button" id="lssQuickApplyStatsBtn">Распределить по классу</button>
    <button class="btn btn-secondary" type="button" id="lssQuickRollStatsBtn">Бросить 4к6 для всех</button>
  </div><p id="lssPriority"></p>
  <details class="lss-play-tip"><summary>Как читать числа и навыки?</summary>
  <p>Крупное число — значение характеристики. Рядом указан модификатор. Например, Мудрость 15 даёт +2 к Восприятию. Если вы владеете навыком, на первом уровне прибавьте ещё +2. В строке навыка уже показан итог.</p>
  <p>Золотая рамка отмечает важные для класса характеристики. «Цена» показывает расход очков до бонусов. Источник владения указан под навыком.</p></details><button id="lssStatsOrigin" type="button" class="btn btn-secondary" hidden></button>
  <div class="lss-score-grid">${STAT_DEFS.map(({key,label})=>`
    <div class="lss-score">
      <div>${ruleLabel(label,escapeHtml,key)}</div>
      <input id="lssQuickCreateStat_${key}" aria-label="${escapeHtml(label)}" ${numericInputAttrs(1,30)} value="10">
      <strong></strong><small></small><details class="lss-linked" ${window.matchMedia("(min-width:951px)").matches ? "open":""}><summary></summary><section></section></details>
    </div>`).join("")}</div>`;
}

function bindCreationStats() {
  const panel = getSection("lssPoints")?.closest("[data-create-panel]");
  if (!panel || panel.dataset.statsBound) return;
  panel.dataset.statsBound = "1";
  getSection("lssStatsOrigin").addEventListener("click",applyQuickSourceAbilityBonuses);
  panel.addEventListener("input", updateCreationStats);
  getSection("lssQuickCreateStatsMethod").addEventListener("change", updateCreationStats);
  getSection("lssQuickCreateClass").addEventListener("change", updateCreationStats);
  updateCreationStats();
}

function renderStatsRulePanel(profile, mode = "edit") {
  const p = profile || {};
  const method = getStatMethodValue(p);
  if (mode === "quick") return renderCreationStats(method);
  const targetPrefix = mode === "quick" ? "lssQuick" : "lssEdit";
  return `
    <div class="lss-editor-checks-block" style="margin:10px 0 12px; padding:10px 12px; border:1px solid rgba(117,203,198,.16); border-radius:14px; background:rgba(5,12,18,.28);">
      <div class="flex-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">Правила характеристик</div>
          <div style="font-weight:900; color:var(--gold,#d6b36a);">Как получены статы</div>
        </div>
        <div class="modal-actions" style="gap:6px; margin:0;">
          <button class="btn btn-secondary" type="button" id="${targetPrefix}ApplyStatsBtn">Стандарт под класс</button>
          <button class="btn btn-secondary" type="button" id="${targetPrefix}RollStatsBtn">🎲 4к6</button>
        </div>
      </div>
      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:8px;">
        <div class="filter-group"><label>Метод</label><select id="${mode === "quick" ? "lssQuickCreateStatsMethod" : "lssEdit_statsMethod"}">${getStatsMethodOptionsHtml(method)}</select></div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Стандарт:</strong>&nbsp;15, 14, 13, 12, 10, 8 — кнопка раскидывает по важным статам класса.</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Покупка очков:</strong>&nbsp;бюджет 27 очков до бонусов. В готовом листе указаны итоговые значения.</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Броски:</strong>&nbsp;4к6, убрать меньшую, сумма трёх. Результат сразу попадает в поля.</div>
      </div>
    </div>
  `;
}

function renderHpRulePanel(profile, mode = "edit") {
  const hp = getHpFormulaPreview(profile);
  const prefix = mode === "quick" ? "lssQuick" : "lssEdit";
  return `
    <div class="lss-editor-checks-block" style="margin:10px 0 12px; padding:10px 12px; border:1px solid rgba(199,162,91,.18); border-radius:14px; background:rgba(5,12,18,.28);">
      <div class="flex-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">Правила HP</div>
          <div style="font-weight:900; color:var(--gold,#d6b36a);">Среднее / бросок / ручное</div>
        </div>
        <div class="modal-actions" style="gap:6px; margin:0;">
          <button class="btn btn-secondary" type="button" id="${prefix}ApplyAverageHpBtn">≈ Среднее</button>
          <button class="btn btn-secondary" type="button" id="${prefix}RollHpBtn">🎲 Бросить прирост</button>
        </div>
      </div>
      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:8px;">
        <div class="filter-group"><label>Метод HP</label><select id="${mode === "quick" ? "lssQuickCreateHpMode" : "lssEdit_hpMode"}">${getHpModeOptionsHtml(hp.mode)}</select></div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Формула:</strong>&nbsp;${escapeHtml(hp.text)}</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Текущий максимум:</strong>&nbsp;${escapeHtml(String(hp.maxHp || "—"))}. Метод: ${escapeHtml(hp.modeLabel)}.</div>
      </div>
    </div>
  `;
}

function renderLssMulticlassAdditionalRow(row, index, enabled = true) {
  const guide = getLssClassGuideByAny(row?.class_id || row?.class_name);
  const className = guide?.label || row?.class_name || "";
  const subclassName = row?.subclass_name || "";
  const requirement = guide ? getLssMulticlassRequirementResult(LSS_STATE.profile || {}, row) : { ok: false, text: "класс не найден" };
  return `
    <div class="lss-multiclass-row" data-lss-multiclass-row="${index}" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,175px),1fr)); gap:8px; align-items:end; padding:9px; border:1px solid rgba(117,203,198,.16); border-radius:12px; background:rgba(4,10,16,.34);">
      <div class="filter-group"><label>Класс</label><select data-lss-multiclass-class ${enabled ? "" : "disabled"}>${getLssClassSelectOptionsHtml(className)}</select></div>
      <div class="filter-group"><label>Уровни</label><input data-lss-multiclass-level type="number" min="1" max="20" value="${escapeHtml(String(row?.level || 1))}" ${enabled ? "" : "disabled"}></div>
      <div class="filter-group"><label>Подкласс</label><select data-lss-multiclass-subclass ${enabled ? "" : "disabled"}>${getLssSubclassSelectOptionsHtml(className, subclassName)}</select></div>
      <button class="btn btn-danger" type="button" data-lss-multiclass-remove ${enabled ? "" : "disabled"}>Убрать</button>
      <div class="muted" data-lss-multiclass-requirement style="grid-column:1/-1; font-size:.76rem;">${requirement.ok ? "✓" : "!"} ${escapeHtml(requirement.text || "требования не определены")}</div>
    </div>`;
}

function collectLssMulticlassRowsFromDom() {
  const profile = LSS_STATE.profile || {};
  const primaryClass = compactText(getSection("lssEdit_charClass")?.value || unwrapValue(profile?.info?.charClass, ""));
  const primarySubclass = compactText(getSection("lssEdit_charSubclass")?.value || unwrapValue(profile?.info?.charSubclass, ""));
  const primaryGuide = getLssClassGuideByAny(primaryClass);
  const primaryLevel = clampNumber(getSection("lssMultiPrimaryLevel")?.value || unwrapValue(profile?.info?.level, 1), 1, 20, 1);
  const rows = [normalizeLssClassProgressionEntry({
    id: "class-row-primary",
    class_id: primaryGuide?.id || "",
    class_name: primaryGuide?.label || primaryClass,
    subclass_name: primarySubclass,
    level: primaryLevel,
    is_starting_class: true,
    source: "lss_constructor",
  }, 0)];
  document.querySelectorAll("#lssMulticlassRows [data-lss-multiclass-row]").forEach((node, index) => {
    const className = compactText(node.querySelector("[data-lss-multiclass-class]")?.value || "");
    if (!className) return;
    const guide = getLssClassGuideByAny(className);
    rows.push(normalizeLssClassProgressionEntry({
      id: `class-row-${index + 2}`,
      class_id: guide?.id || "",
      class_name: guide?.label || className,
      subclass_name: compactText(node.querySelector("[data-lss-multiclass-subclass]")?.value || ""),
      level: clampNumber(node.querySelector("[data-lss-multiclass-level]")?.value, 1, 20, 1),
      is_starting_class: false,
      source: "lss_constructor",
    }, index + 1));
  });
  return rows;
}

function refreshLssMulticlassPanelSummary() {
  const rows = collectLssMulticlassRowsFromDom();
  const total = rows.reduce((sum, row) => sum + row.level, 0);
  const target = getSection("lssMulticlassTotal");
  if (target) {
    target.textContent = `${total}/20 уровней • ${rows.map((row) => `${row.class_name} ${row.level}`).join(" / ")}`;
    target.style.color = total > 20 ? "#ff8c8c" : "";
  }
}

function renderMulticlassPanel(profile) {
  const p = profile || {};
  const info = p.info || {};
  const contract = getLssClassProgressionContract(p);
  const enabled = Boolean(unwrapValue(info.multiclassEnabled, false));
  const primary = contract.rows[0] || normalizeLssClassProgressionEntry({
    class_name: unwrapValue(info.charClass, ""),
    subclass_name: unwrapValue(info.charSubclass, ""),
    level: unwrapValue(info.level, 1),
    is_starting_class: true,
  }, 0);
  const additional = enabled ? contract.rows.slice(1) : [];
  const primaryRequirement = primary.class_id ? getLssMulticlassRequirementResult(p, primary) : null;
  const expectedSlots = getExpectedSpellSlotsForProgression({ ...contract, rows: enabled ? contract.rows : [primary] });
  const slotLabel = expectedSlots.slots.length
    ? expectedSlots.slots.map((slot) => `${slot.level}:${slot.total}`).join(" • ")
    : "общих ячеек нет";
  const pactLabel = expectedSlots.pact ? ` • договор ${expectedSlots.pact.slots}×${expectedSlots.pact.level}` : "";

  return `
    <div class="lss-editor-checks-block" style="margin:10px 0 12px; padding:10px 12px; border:1px solid rgba(117,203,198,.16); border-radius:14px; background:rgba(5,12,18,.28);">
      <div class="flex-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">Мультикласс 5e 2014</div>
          <div style="font-weight:900; color:var(--gold,#d6b36a);">Уровни классов, ячейки и ресурсы</div>
        </div>
        <label class="btn ${enabled ? "btn-primary" : "btn-secondary"}" style="cursor:pointer;">
          <input id="lssEdit_multiclassEnabled" type="checkbox" style="display:none;" ${enabled ? "checked" : ""}>
          ${enabled ? "✓ Мультикласс включён" : "＋ Мультикласс"}
        </label>
      </div>
      <input id="lssEdit_multiclass" type="hidden" value="${escapeHtml(contract.legacy_text || "")}">
      <div style="display:grid; gap:8px;">
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,165px),1fr)); gap:8px; align-items:end; padding:9px; border:1px solid rgba(199,162,91,.24); border-radius:12px; background:rgba(22,17,8,.24);">
          <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Стартовый класс:</strong>&nbsp;${escapeHtml(primary.class_name || "не выбран")}<br><span class="muted">Даёт стартовые спасброски и полный набор владений.</span></div>
          <div class="filter-group"><label>Уровни</label><input id="lssMultiPrimaryLevel" type="number" min="1" max="20" value="${escapeHtml(String(primary.level || 1))}" ${enabled ? "" : "disabled"}></div>
          <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Требования:</strong>&nbsp;${primaryRequirement ? `${primaryRequirement.ok ? "✓" : "!"} ${escapeHtml(primaryRequirement.text)}` : "выбери класс"}</div>
        </div>
        <div id="lssMulticlassRows" style="display:grid; gap:8px;">${additional.map((row, index) => renderLssMulticlassAdditionalRow(row, index, enabled)).join("")}</div>
      </div>
      <div class="modal-actions" style="gap:7px; margin:10px 0 0; flex-wrap:wrap;">
        <button class="btn btn-secondary" type="button" id="lssAddMulticlassRowBtn" ${enabled ? "" : "disabled"}>＋ Добавить класс</button>
        <button class="btn btn-primary" type="button" id="lssApplyMulticlassBtn" ${enabled ? "" : "disabled"}>Применить схему</button>
        <span class="meta-item" id="lssMulticlassTotal">${escapeHtml(`${contract.total_level}/20 уровней • ${getLssClassProgressionDisplay(contract) || "один класс"}`)}</span>
      </div>
      <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:8px; margin-top:8px;">
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Общие ячейки:</strong>&nbsp;${escapeHtml(slotLabel + pactLabel)}${expectedSlots.caster_level ? ` • уровень заклинателя ${escapeHtml(String(expectedSlots.caster_level))}` : ""}</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Extra Attack:</strong>&nbsp;не складывается; берётся лучший результат среди классов.</div>
        <div class="meta-item" style="white-space:normal; align-items:flex-start;"><strong>Ресурсы:</strong>&nbsp;Ки, очки чародейства, Божественный канал, Всплеск действий и другие считаются по уровню своего класса.</div>
      </div>
      <details style="margin-top:8px;">
        <summary class="muted" style="cursor:pointer;">Как считаются ячейки</summary>
        <div class="muted" style="margin-top:7px; line-height:1.45;">Полные заклинатели дают весь уровень, паладин/следопыт — половину с округлением вниз, изобретатель — половину вверх, Мистический рыцарь — треть. Магия договора колдуна остаётся отдельным пулом.</div>
      </details>
    </div>
  `;
}

function renderDerivedProficiencySummary(profile) {
  const p = profile || {};
  const classGuide = getLssClassGuide(unwrapValue(p?.info?.charClass, ""));
  const raceGuide = getLssRaceGuide(unwrapValue(p?.info?.race, ""));
  const backgroundGuide = getLssBackgroundGuide(unwrapValue(p?.info?.background, ""));
  const rows = [];
  if (classGuide) rows.push(`Класс: спасброски ${formatStatList(classGuide.saves)}, броня — ${classGuide.armor || "—"}, оружие — ${classGuide.weapons || "—"}`);
  if (raceGuide) rows.push(`Раса: размер ${raceGuide.size}, скорость ${raceGuide.speed} фт., языки — ${raceGuide.languages || "—"}`);
  if (backgroundGuide) rows.push(`Предыстория: навыки ${formatSkillList(backgroundGuide.skills)}, инструменты/языки — ${joinNonEmpty([backgroundGuide.tools, backgroundGuide.languages], "; ") || "—"}`);
  if (!rows.length) return "";
  return `
    <div class="lss-editor-checks-block" style="margin-bottom:12px;">
      <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Владения от источников</div>
      <div style="display:grid; gap:8px;">
        ${rows.map((row) => `<div class="meta-item" style="white-space:normal; justify-content:flex-start;">${escapeHtml(row)}</div>`).join("")}
      </div>
      <div class="muted" style="margin-top:8px; font-size:0.76rem;">Кнопки ниже — не сырой чеклист: ✓ уже есть владение, + можно вручную добавить. При сохранении класс/раса/предыстория снова подставят свои владения.</div>
    </div>
  `;
}

function renderEditPanel(profile) {
  const p = profile || {};
  const info = p.info || {};
  const subInfo = p.subInfo || {};
  const vitality = p.vitality || {};
  const coins = getCoins(p);
  const portraitUrl = getPortraitUrl(p);

  return `
    <div class="cabinet-block lss-editor-shell" id="lssEditPanel" style="${LSS_STATE.editPanelOpen ? "" : "display:none;"} margin-bottom:12px;">
      <h3>Редактор персонажа</h3>
      <nav class="lss-jump-rail" aria-label="Разделы редактора">
        ${[["Identity", "Основа"], ["Origins", "Происхождение"], ["Vitals", "Бой"], ["Portrait", "Портрет"], ["Story", "История"],
          ["Loadout", "Снаряжение"], ["Notes", "Заметки"], ["Actions", "К сохранению"]]
          .map(([id, title]) => `<button class="btn btn-secondary" type="button" data-lss-jump="lssEdit${id}">${title}</button>`).join("")}
      </nav>
      ${renderLssSheetChecklist(p)}

      <div class="lss-editor-grid">
        <details class="lss-editor-section" name="lss-edit-section" id="lssEditIdentity" open>
          <summary>Основа персонажа</summary>
          <div class="profile-grid">
            <div class="filter-group"><label for="lssEdit_name">Имя</label><input id="lssEdit_name" type="text" maxlength="60" data-lss-text="name" value="${escapeHtml(safeText(unwrapValue(p.name, ""), ""))}" /></div>
            <div class="filter-group"><label>Класс</label><select id="lssEdit_charClass" data-lss-text="short">${getLssClassSelectOptionsHtml(unwrapValue(info.charClass, ""))}</select></div>
            <div class="filter-group"><label>Подкласс</label><select id="lssEdit_charSubclass" data-lss-text="short">${getLssSubclassSelectOptionsHtml(unwrapValue(info.charClass, ""), unwrapValue(info.charSubclass, ""))}</select><div id="lssEditSubclassHint">${renderLssSubclassHint(unwrapValue(info.charClass, ""), unwrapValue(info.charSubclass, ""), unwrapValue(info.level, 1))}</div></div>
            <div class="filter-group" id="lssEditHunterPreyGroup" ${/^(охотник|hunter)$/i.test(unwrapValue(info.charSubclass, "")) && Number(unwrapValue(info.level, 1)) >= 3 ? "" : "hidden"}>
              <label for="lssEdit_hunterPrey">Добыча охотника</label>
              <select id="lssEdit_hunterPrey">
                <option value="">Не выбрано</option>
                ${Object.entries({ colossus_slayer: "Убийца колоссов", giant_killer: "Убийца великанов", horde_breaker: "Сокрушитель орд" }).map(([value,label]) =>
                  `<option value="${value}" ${unwrapValue(info.hunterPrey, "") === value ? "selected" : ""}>${label}</option>`).join("")}
              </select>
            </div>
            <div class="filter-group"><label>Уровень</label><input id="lssEdit_level" ${numericInputAttrs(1, 20)} value="${escapeHtml(safeText(unwrapValue(info.level, "1"), "1"))}" /></div>
          </div>
          <details class="lss-guide-fold"><summary>Сравнить классы</summary>${classPicker("edit")}</details>
          <details class="lss-guide-fold" ${unwrapValue(info.multiclassEnabled, false) ? "open" : ""}>
            <summary>Мультикласс</summary>
            ${renderMulticlassPanel(p)}
          </details>
          <details class="lss-guide-fold"><summary>Источники бонусов</summary>${renderLssMechanicsSources(p)}</details>
          <details class="lss-guide-fold"><summary>Владения и подробности класса</summary>${renderLssClassGuidanceCard(unwrapValue(info.charClass, ""), { mode: "edit" })}</details>
          <details class="lss-guide-fold"><summary>Особенности по уровням</summary>${renderLssRulesProgressionPanel("edit")}</details>
          ${renderLssAsiFeatPanel("edit")}

        </details>
        <details class="lss-editor-section" name="lss-edit-section" id="lssEditOrigins">
          <summary>Происхождение и внешность</summary>
          <div class="profile-grid">
            <div class="filter-group"><label>Раса</label><select id="lssEdit_race" data-lss-text="short">${getLssRaceSelectOptionsHtml(unwrapValue(info.race, ""))}</select></div>
            <div class="filter-group"><label>Подраса / вариант</label><select id="lssEdit_subrace" data-lss-text="short">${getLssSubraceSelectOptionsHtml(unwrapValue(info.race, ""), unwrapValue(info.subrace, ""))}</select><div id="lssEditSubraceHint">${renderLssSubraceHint(unwrapValue(info.race, ""), unwrapValue(info.subrace, ""))}</div></div>
            ${renderDraconicAncestryField("lssEdit_draconicAncestry", unwrapValue(info.race, ""), unwrapValue(info.subrace, ""), unwrapValue(info.draconicAncestry, ""))}
            <div class="filter-group"><label>Предыстория</label><select id="lssEdit_background" data-lss-text="short">${getLssBackgroundSelectOptionsHtml(unwrapValue(info.background, ""))}</select></div>
            <div class="filter-group"><label>Размер</label><select id="lssEdit_size">${getSizeOptionsHtml(unwrapValue(info.size, "medium"))}</select></div>
            <div class="filter-group"><label>Опыт</label><input id="lssEdit_experience" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(info.experience, "0"), "0"))}" /></div>
          </div>
          ${originOverview("edit")}
            <div class="filter-group lss-ref-field-main"><label>Мировоззрение</label>${renderLssAlignmentGrid("lssEdit_alignment", unwrapValue(info.alignment, ""))}</div>
          <div class="profile-grid" style="margin-top:12px;">
            <div class="filter-group"><label>Возраст</label><input id="lssEdit_age" type="text" inputmode="numeric" value="${escapeHtml(safeText(unwrapValue(subInfo.age, ""), ""))}" /></div>
            <div class="filter-group"><label>Рост</label><input id="lssEdit_height" type="text" inputmode="decimal" value="${escapeHtml(safeText(unwrapValue(subInfo.height, ""), ""))}" /></div>
            <div class="filter-group"><label>Вес</label><input id="lssEdit_weight" type="text" inputmode="decimal" value="${escapeHtml(safeText(unwrapValue(subInfo.weight, ""), ""))}" /></div>
            <div class="filter-group"><label>Глаза</label><input id="lssEdit_eyes" type="text" value="${escapeHtml(safeText(unwrapValue(subInfo.eyes, ""), ""))}" /></div>
            <div class="filter-group"><label>Кожа</label><input id="lssEdit_skin" type="text" value="${escapeHtml(safeText(unwrapValue(subInfo.skin, ""), ""))}" /></div>
            <div class="filter-group"><label>Волосы</label><input id="lssEdit_hair" type="text" value="${escapeHtml(safeText(unwrapValue(subInfo.hair, ""), ""))}" /></div>
          </div>
        </details>

        <details class="lss-editor-section" name="lss-edit-section" id="lssEditVitals">
          <summary>Бой и характеристики</summary>
          <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));">
            <div class="filter-group"><label>HP текущие</label><input id="lssEdit_hpCurrent" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(vitality["hp-current"], "0"), "0"))}" /></div>
            <div class="filter-group"><label>HP максимум</label><input id="lssEdit_hpMax" ${numericInputAttrs(1)} value="${escapeHtml(safeText(unwrapValue(vitality["hp-max"], "1"), "1"))}" /></div>
            <div class="filter-group"><label>Временные HP</label><input id="lssEdit_hpTemp" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(vitality["hp-temp"], "0"), "0"))}" /></div>
            <div class="filter-group"><label>Кость хитов класса</label><select id="lssEdit_hitDie">${getHitDieOptionsHtml(getHitDieValue(p))}</select><small class="muted">тип кости: d6/d8/d10...</small></div>
            <div class="filter-group"><label>Кости отдыха</label><input id="lssEdit_hitDiceCurrent" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(vitality["hp-dice-current"], unwrapValue(info.level, "1")), "1"))}" /><small class="muted">сколько костей хитов доступно</small></div>
            <div class="filter-group"><label>КБ итоговая</label><input id="lssEdit_ac" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(vitality.ac, "10"), "10"))}" /></div>
            <div class="filter-group"><label>Скорость, фт.</label><input id="lssEdit_speed" ${numericInputAttrs(0)} value="${escapeHtml(safeText(unwrapValue(vitality.speed, "30"), "30"))}" /></div>
            <div class="filter-group"><label>Инициатива <small>авто от Ловкости</small></label><input id="lssEdit_initiative" type="number" inputmode="numeric" value="${escapeHtml(String(getInitiativeModifier(p)))}" data-auto-value="${escapeHtml(String(getDexInitiative(p)))}" /><input id="lssEdit_initiativeAuto" type="hidden" value="${String(unwrapValue(vitality.initiative, "")) === "" ? "1" : "0"}"><small class="muted">Авто сейчас: ${escapeHtml(formatSigned(getDexInitiative(p)))}. Можно вписать вручную.</small></div>
            <div class="filter-group"><label>Бонус владения</label><input id="lssEdit_proficiency" ${numericInputAttrs(0)} value="${escapeHtml(String(getProficiencyBonus(p)))}" /></div>
          </div>
          ${renderHpRulePanel(p, "edit")}
          ${renderVitalsFormulaSummary(p)}
          ${renderStatsRulePanel(p, "edit")}
          <div class="profile-grid" style="margin-top:12px;">
            <div class="filter-group"><label>Сила <small>STR</small></label><input id="lssEdit_stat_str" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.str?.score, 10)))}" /></div>
            <div class="filter-group"><label>Ловкость <small>DEX</small></label><input id="lssEdit_stat_dex" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.dex?.score, 10)))}" /></div>
            <div class="filter-group"><label>Телосложение <small>CON</small></label><input id="lssEdit_stat_con" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.con?.score, 10)))}" /></div>
            <div class="filter-group"><label>Интеллект <small>INT</small></label><input id="lssEdit_stat_int" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.int?.score, 10)))}" /></div>
            <div class="filter-group"><label>Мудрость <small>WIS</small></label><input id="lssEdit_stat_wis" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.wis?.score, 10)))}" /></div>
            <div class="filter-group"><label>Харизма <small>CHA</small></label><input id="lssEdit_stat_cha" ${numericInputAttrs(1, 30)} value="${escapeHtml(String(unwrapValue(p?.stats?.cha?.score, 10)))}" /></div>
          </div>

          ${renderAbilityFormulaHint(p)}

          ${renderDerivedProficiencySummary(p)}

          <div class="lss-editor-checks-block">
            <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Спасброски с владением</div>
            <div class="lss-editor-check-grid lss-editor-check-grid-stats" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:8px;">
              ${STAT_DEFS.map(({ key, label }) => renderProficiencyChoice({
                id: `lssEdit_save_${key}`,
                checked: hasSaveProficiency(p, key),
                label,
                hint: key.toUpperCase(),
                source: getNested(p, `saves.${key}.source`, hasSaveProficiency(p, key) ? "class" : ""),
                kind: "save",
                modifier: getSaveModifier(p, key),
              })).join("")}
            </div>
          </div>

          <div class="lss-editor-checks-block">
            <div class="flex-between" style="align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:8px;"><div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em;">Навыки с владением</div><div class="muted" style="font-size:0.76rem;">+ добавляет владение сразу; ⚙ = вручную</div></div>
            <div class="lss-editor-check-grid" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:8px;">
              ${Object.entries(SKILL_BASE_STATS).map(([skillKey, baseStat]) => renderProficiencyChoice({
                id: `lssEdit_skill_${lssEditDomKey(skillKey)}`,
                checked: isSkillProficient(p, skillKey),
                label: SKILL_LABELS[skillKey] || skillKey,
                hint: getStatShortLabel(baseStat),
                source: getNested(p, `skills.${skillKey}.source`, isSkillProficient(p, skillKey) ? "manual" : ""),
                kind: "skill",
                modifier: getSkillModifier(p, skillKey),
              })).join("")}
            </div>
          </div>

          <div class="lss-editor-checks-block">
            <div class="muted" style="font-size:0.72rem; text-transform:uppercase; letter-spacing:0.08em; margin-bottom:8px;">Монеты</div>
            <div class="profile-grid">
              <div class="filter-group"><label>Платина</label><input id="lssEdit_coin_pp" ${numericInputAttrs(0)} value="${escapeHtml(String(coins.pp))}" /></div>
              <div class="filter-group"><label>Золото</label><input id="lssEdit_coin_gp" ${numericInputAttrs(0)} value="${escapeHtml(String(coins.gp))}" /></div>
              <div class="filter-group"><label>Электрум</label><input id="lssEdit_coin_ep" ${numericInputAttrs(0)} value="${escapeHtml(String(coins.ep))}" /></div>
              <div class="filter-group"><label>Серебро</label><input id="lssEdit_coin_sp" ${numericInputAttrs(0)} value="${escapeHtml(String(coins.sp))}" /></div>
              <div class="filter-group"><label>Медь</label><input id="lssEdit_coin_cp" ${numericInputAttrs(0)} value="${escapeHtml(String(coins.cp))}" /></div>
            </div>
          </div>
        </details>

        <details class="lss-editor-section" name="lss-edit-section" id="lssEditPortrait">
          <summary>Портрет</summary>
          <div class="profile-grid" style="align-items:start;">
            <div>
              ${
                portraitUrl
                  ? `
                    <div class="trader-modal-image-wrap" style="max-width:220px;">
                      <img
                        class="trader-modal-image"
                        src="${escapeHtml(portraitUrl)}"
                        alt="Фото персонажа"
                        loading="lazy"
                        referrerpolicy="no-referrer"
                        onerror="this.closest('.trader-modal-image-wrap')?.insertAdjacentHTML('afterend','<div class=&quot;stat-box&quot; style=&quot;min-height:220px;display:flex;align-items:center;justify-content:center;font-size:48px;&quot;>🧙</div>'); this.closest('.trader-modal-image-wrap')?.remove();"
                      />
                    </div>
                  `
                  : `<div class="stat-box" style="min-height:220px;display:flex;align-items:center;justify-content:center;font-size:48px;">🧙</div>`
              }
            </div>
            <div>
              <div class="filter-group">
                <label>Ссылка на фото / data:image</label>
                <input id="lssEdit_portrait" type="text" value="${escapeHtml(safeText(portraitUrl, ""))}" placeholder="https://... или data:image/..." />
              </div>
              <div class="modal-actions" style="margin-top:10px;">
                <button class="btn btn-primary" type="button" id="lssPickImageBtn">Выбрать фото</button>
                <button class="btn" type="button" id="lssApplyPortraitBtn">Применить ссылку</button>
                <button class="btn btn-danger" type="button" id="lssClearImageBtn">Убрать фото</button>
                <input id="lssImageFileInput" type="file" accept="image/*" style="display:none;" />
              </div>
              <div class="muted" style="margin-top:10px;">Можно вставить ссылку на картинку или выбрать локальный файл. Локальное фото сохранится в браузере.</div>
            </div>
          </div>
        </details>

        <details class="lss-editor-section" name="lss-edit-section" id="lssEditStory">
          <summary>История и личность</summary>
          <div class="profile-grid">
            ${entryEditor(p, "appearance", "Внешность")}
            ${entryEditor(p, "background", "Предыстория", "backgroundText")}
            ${entryEditor(p, "personality", "Характер")}
            ${entryEditor(p, "ideals", "Идеалы")}
            ${entryEditor(p, "bonds", "Привязанности")}
            ${entryEditor(p, "flaws", "Слабости")}
          </div>
        </details>
        <details class="lss-editor-section" name="lss-edit-section" id="lssEditLoadout">
          <summary>Снаряжение и особенности</summary>
          <div class="profile-grid">
            ${entryEditor(p, "equipment", "Снаряжение")}
            ${entryEditor(p, "prof", "Владения и языки", "proficiencies")}
            ${entryEditor(p, "allies", "Союзники")}
            ${entryEditor(p, "quests", "Цели и задачи", "goals")}
            ${entryEditor(p, "features", "Свои особенности")}
            ${entryEditor(p, "traits", "Свои черты")}
            ${entryEditor(p, "attacks", "Боевые заметки")}
          </div>
        </details>
        <details class="lss-editor-section" name="lss-edit-section" id="lssEditNotes">
          <summary>Заметки и свои правила</summary>
          <p>Эти записи видны в листе. Броски и эффекты в бою рассчитываются отдельно.</p>
          <div class="profile-grid">
            ${entryEditor(p, "custom-skills", "Свои навыки")}
            ${entryEditor(p, "custom-spells", "Свои заклинания")}
            ${entryEditor(p, "custom-conditions", "Свои состояния и условия")}
            ${journalKeys(p).map(key => entryEditor(p, key, "Заметка " + key.slice(6))).join("")}
          </div>
          <button type="button" class="btn btn-secondary" id="lssAddJournalEntry">Добавить заметку</button>
        </details>
      </div>

      <div class="modal-actions" id="lssEditActions" style="margin-top:12px;">
        <button class="btn btn-success" type="button" id="lssSaveEditBtn">Сохранить персонажа в профиль</button>
        <button class="btn btn-secondary" type="button" id="lssSaveAsNewBottomBtn">Сохранить как нового</button>
        <button class="btn btn-secondary" type="button" data-lss-jump-top="1">Наверх</button>
      </div>

      <div class="muted" style="margin-top:10px;">
        Сохраняются основа персонажа, боевые цифры, характеристики, спасброски, навыки, монеты и текстовые блоки. Сложные оружие/заклинания из импортированного JSON не стираются.
      </div>
    </div>
  `;
}

async function readFileAsText(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
    reader.readAsText(file);
  });
}


function refreshClassGuidePanel(inputId, panelId) {
  const input = getSection(inputId);
  const panel = getSection(panelId);
  if (!input || !panel) return;
  const mode = panelId.includes("Edit") ? "edit" : "quick";
  const levelValue = mode === "edit" ? getSection("lssEdit_level")?.value : getSection("lssQuickCreateLevel")?.value;
  const html = renderLssClassGuidanceCard(input.value || "", { mode, level: levelValue });
  const temp = document.createElement("div");
  temp.innerHTML = html.trim();
  const next = temp.firstElementChild;
  if (next) panel.replaceWith(next);
  refreshLssDependentChoiceLists(mode);
}

function refreshLssDependentChoiceLists(mode = "edit") {
  const isEdit = mode === "edit";
  const classInput = getSection(isEdit ? "lssEdit_charClass" : "lssQuickCreateClass");
  const raceInput = getSection(isEdit ? "lssEdit_race" : "lssQuickCreateRace");
  const subclassList = getSection(isEdit ? "lssEditSubclassOptions" : "lssQuickSubclassOptions");
  const subclassControl = getSection(isEdit ? "lssEdit_charSubclass" : "lssQuickCreateSubclass");
  const subraceDatalist = getSection(isEdit ? "lssEditSubraceOptions" : "lssQuickSubraceOptions");
  const subraceControl = getSection(isEdit ? "lssEdit_subrace" : "lssQuickCreateSubrace");

  const className = readLssChoiceControlValue(isEdit ? "lssEdit_charClass" : "lssQuickCreateClass", "");
  const currentSubclass = readLssChoiceControlValue(isEdit ? "lssEdit_charSubclass" : "lssQuickCreateSubclass", "");
  if (subclassList) subclassList.innerHTML = getLssSubclassOptionsHtml(className);
  if (subclassControl?.tagName === "SELECT") {
    subclassControl.innerHTML = getLssSubclassSelectOptionsHtml(className, currentSubclass);
    if (currentSubclass && !getLssSubclassGuide(className, currentSubclass)) {
      subclassControl.value = "";
    } else {
      subclassControl.value = currentSubclass;
    }
  }

  const raceName = readLssChoiceControlValue(isEdit ? "lssEdit_race" : "lssQuickCreateRace", "");
  const currentSubrace = readLssChoiceControlValue(isEdit ? "lssEdit_subrace" : "lssQuickCreateSubrace", "");
  if (subraceDatalist) subraceDatalist.innerHTML = getLssSubraceOptionsHtml(raceName);
  if (subraceControl?.tagName === "SELECT") {
    subraceControl.innerHTML = getLssSubraceSelectOptionsHtml(raceName, currentSubrace);
    if (currentSubrace && !getLssSubraceGuide(raceName, currentSubrace)) {
      subraceControl.value = "";
    } else {
      subraceControl.value = currentSubrace;
    }
  }

  const ancestry = getSection(isEdit ? "lssEdit_draconicAncestry" : "lssQuickDraconicAncestry");
  if (ancestry) ancestry.parentElement.style.display = showDraconicAncestry(raceName, subraceControl?.value || currentSubrace) ? "" : "none";
  refreshLssChoiceHintBlocks(mode);
}

function refreshLssChoiceHintBlocks(mode = "quick") {
  const isEdit = mode === "edit";
  const ctx = getFormSelectionContext(mode);
  const level = getLssFormLevel(mode);

  const hunterPreyGroup = isEdit ? getSection("lssEditHunterPreyGroup") : null;
  if (hunterPreyGroup) hunterPreyGroup.hidden = !/^(охотник|hunter)$/i.test(ctx.subclassName) || level < 3;

  const subclassHint = getSection(isEdit ? "lssEditSubclassHint" : "lssQuickSubclassHint");
  if (subclassHint) {
    subclassHint.innerHTML = renderLssSubclassHint(ctx.className, ctx.subclassName, level);
  }

  const subraceHint = getSection(isEdit ? "lssEditSubraceHint" : "lssQuickSubraceHint");
  if (subraceHint) {
    subraceHint.innerHTML = renderLssSubraceHint(ctx.raceName, ctx.subraceName);
  }
}

function scheduleLssConstructorDerivedRefresh(mode = "quick") {
  const key = mode === "edit" ? "editConstructorRefreshTimer" : "quickConstructorRefreshTimer";
  if (LSS_STATE[key]) window.clearTimeout(LSS_STATE[key]);
  LSS_STATE[key] = window.setTimeout(() => {
    syncLssChoiceSnapshot(mode);
    refreshLssChoiceHintBlocks(mode);
    refreshLssSourceBonusesPanel(mode);
    refreshLssRulesProgressionPanel(mode);
    refreshLssAsiFeatPanel(mode);
    LSS_STATE[key] = null;
  }, 0);
}

function bindLssConstructorDelegatedRefresh() {
  if (LSS_STATE.constructorDelegatedRefreshBound === "1") return;
  LSS_STATE.constructorDelegatedRefreshBound = "1";
  const handle = (event) => {
    const target = event.target;
    if (!target?.id) return;
    const id = String(target.id);
    const isQuick = id.startsWith("lssQuickCreate");
    const isEdit = id.startsWith("lssEdit_");
    if (!isQuick && !isEdit) return;
    const mode = isEdit ? "edit" : "quick";

    if (id === "lssQuickCreateClass") {
      refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
      refreshLssDependentChoiceLists("quick");
      applyQuickClassDefaults();
      applyQuickDexDefaults();
      reconcileQuickSourceAbilityBonuses();
    } else if (id === "lssQuickCreateRace") {
      reconcileQuickSourceAbilityBonuses();
      applyQuickRaceDefaults();
    } else if (id === "lssEdit_charClass") {
      refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
      refreshLssDependentChoiceLists("edit");
    } else if (id === "lssEdit_race") {
      refreshLssDependentChoiceLists("edit");
    }

    scheduleLssConstructorDerivedRefresh(mode);
  };
  document.addEventListener("change", handle);
  document.addEventListener("input", handle);
}

function applyEditFormLive(toastMessage = "Лист обновлён локально") {
  if (!getSection("lssEditPanel") || !LSS_STATE.profile) return;
  const nextProfile = normalizeLssProfileForSave(applyBasicFormToProfile(collectEditFormData()));
  setLssData(nextProfile, { persistLocal: true, source: "manual" });
  LSS_STATE.editPanelOpen = true;
  renderLSS();
  if (toastMessage) showToast(toastMessage);
}

function applyQuickClassDefaults() {
  const classInput = getSection("lssQuickCreateClass");
  const guide = getLssClassGuide(classInput?.value || "");
  const levelInput = getSection("lssQuickCreateLevel");
  const proficiencyInput = getSection("lssQuickCreateProficiency");
  const hpInput = getSection("lssQuickCreateHp");
  const hpMaxInput = getSection("lssQuickCreateHpMax");
  const hitDieSelect = getSection("lssQuickCreateHitDie");
  const hitDiceInput = getSection("lssQuickCreateHitDiceCurrent");
  const conInput = getSection("lssQuickCreateStat_con");

  if (proficiencyInput) {
    proficiencyInput.value = String(getProficiencyBonusByLevel(levelInput?.value || 1));
  }

  if (!guide) return;

  if (hitDieSelect) hitDieSelect.value = `d${guide.hitDie}`;
  if (hitDiceInput && (!String(hitDiceInput.value || "").trim() || hitDiceInput.value === "1" || hitDiceInput.dataset.autoValue === hitDiceInput.value)) {
    const levelValue = Math.max(1, toNumber(levelInput?.value || 1, 1));
    hitDiceInput.value = String(levelValue);
    hitDiceInput.dataset.autoValue = String(levelValue);
  }

  const conScore = toNumber(conInput?.value, 10);
  const hpMode = normalizeHpMode(getSection("lssQuickCreateHpMode")?.value || "average", "average");
  const levelValueForHp = Math.max(1, toNumber(levelInput?.value || 1, 1));
  const expectedHp = hpMode === "average"
    ? getAverageHpForLevel(`d${guide.hitDie}`, levelValueForHp, statMod(conScore))
    : getExpectedLevelOneHp(guide, conScore);
  const currentClass = String(classInput?.value || "").trim();
  const previousClass = classInput?.dataset?.appliedClass || "";
  const classChanged = currentClass && currentClass !== previousClass;

  const canTouchHp = (el) => {
    if (!el || hpMode !== "average") return false;
    const value = String(el.value || "").trim();
    return classChanged || value === "" || value === "10" || value === String(el.dataset.autoValue || "");
  };

  if (canTouchHp(hpInput)) {
    hpInput.value = String(expectedHp);
    hpInput.dataset.autoValue = String(expectedHp);
  }
  if (canTouchHp(hpMaxInput)) {
    hpMaxInput.value = String(expectedHp);
    hpMaxInput.dataset.autoValue = String(expectedHp);
  }

  if (classInput) classInput.dataset.appliedClass = currentClass;
}

function applyQuickDexDefaults() {
  updateCreationStats();
  if (getSection("lssSkillPlan")?.offsetWidth) refreshCreationSkills();
  const dexInput = getSection("lssQuickCreateStat_dex");
  const initiativeInput = getSection("lssQuickCreateInitiative");
  if (!dexInput || !initiativeInput) return;
  const autoValue = statMod(clampNumber(dexInput.value, 1, 30, 10));
  const previousAuto = String(initiativeInput.dataset.autoValue ?? "");
  const current = String(initiativeInput.value ?? "");
  if (initiativeInput.dataset.manual !== "1" || current === previousAuto || current === "") {
    initiativeInput.value = String(autoValue);
  }
  initiativeInput.dataset.autoValue = String(autoValue);
}

function applyQuickRaceDefaults() {
  const raceInput = getSection("lssQuickCreateRace");
  const sizeSelect = getSection("lssQuickCreateSize");
  const speedInput = getSection("lssQuickCreateSpeed");
  refreshLssDependentChoiceLists("quick");
  const guide = getLssRaceGuide(raceInput?.value || "");
  if (!guide) return;

  if (sizeSelect) {
    const option = LSS_SIZE_OPTIONS.find((item) => item.label === guide.size);
    sizeSelect.value = option?.value || normalizeSizeKey(guide.size || "medium");
  }

  if (speedInput) {
    const current = String(speedInput.value || "").trim();
    if (!current || current === "30" || current === String(speedInput.dataset.autoValue || "")) {
      speedInput.value = String(guide.speed || 30);
      speedInput.dataset.autoValue = String(guide.speed || 30);
    }
  }
}


function getFormHpContext(mode = "quick") {
  const isEdit = mode === "edit";
  const className = getSection(isEdit ? "lssEdit_charClass" : "lssQuickCreateClass")?.value || unwrapValue(LSS_STATE.profile?.info?.charClass, "");
  const hitDie = normalizeHitDie(getSection(isEdit ? "lssEdit_hitDie" : "lssQuickCreateHitDie")?.value || "d8", "d8");
  const level = clampNumber(getSection(isEdit ? "lssEdit_level" : "lssQuickCreateLevel")?.value || unwrapValue(LSS_STATE.profile?.info?.level, 1), 1, 20, 1);
  const conScore = clampNumber(getSection(isEdit ? "lssEdit_stat_con" : "lssQuickCreateStat_con")?.value || getNested(LSS_STATE.profile, "stats.con.score", 10), 1, 30, 10);
  const guide = getLssClassGuide(className);
  return { className, hitDie: guide ? `d${guide.hitDie}` : hitDie, level, conScore, conMod: statMod(conScore) };
}

function setFormHpValues(mode = "quick", hpMax, hpMode = "average") {
  const isEdit = mode === "edit";
  const hpInput = getSection(isEdit ? "lssEdit_hpCurrent" : "lssQuickCreateHp");
  const hpMaxInput = getSection(isEdit ? "lssEdit_hpMax" : "lssQuickCreateHpMax");
  const hpModeSelect = getSection(isEdit ? "lssEdit_hpMode" : "lssQuickCreateHpMode");
  if (hpMaxInput) hpMaxInput.value = String(Math.max(1, toNumber(hpMax, 1)));
  if (hpInput) hpInput.value = String(Math.max(1, toNumber(hpMax, 1)));
  if (hpModeSelect) hpModeSelect.value = normalizeHpMode(hpMode, "average");
  if (!isEdit) refreshCombatHelp();
  if (isEdit) applyEditFormLive(hpMode === "roll" ? "HP увеличены броском" : "HP пересчитаны по среднему");
}

function applyAverageHpToForm(mode = "quick") {
  const ctx = getFormHpContext(mode);
  const hp = getAverageHpForLevel(ctx.hitDie, ctx.level, ctx.conMod);
  setFormHpValues(mode, hp, "average");
}

function rollHpGrowthToForm(mode = "quick") {
  const ctx = getFormHpContext(mode);
  const dieSize = toNumber(String(ctx.hitDie).replace("d", ""), 8);
  if(mode==="quick"){
    let hp=Math.max(1,dieSize+ctx.conMod);
    for(let n=1;n<ctx.level;n++) hp+=Math.max(1,rollDieSize(dieSize)+ctx.conMod);
    setFormHpValues(mode,hp,"roll");
    return;
  }
  const currentMaxInput = getSection(mode === "edit" ? "lssEdit_hpMax" : "lssQuickCreateHpMax");
  const current = Math.max(1, toNumber(currentMaxInput?.value, getAverageHpForLevel(ctx.hitDie, Math.max(1, ctx.level - 1), ctx.conMod)));
  const roll = rollDieSize(dieSize);
  const gain = Math.max(1, roll + ctx.conMod);
  setFormHpValues(mode, current + gain, "roll");
  showToast(`HP бросок: ${ctx.hitDie}=${roll}, Тел ${formatSigned(ctx.conMod)}, прирост ${gain}`);
}

function setStatsFields(mode = "quick", stats = {}, method = "standard-array") {
  const isEdit = mode === "edit";
  const bonuses = isEdit ? {} : creationBonuses();
  STAT_DEFS.forEach(({ key }) => {
    const input = getSection(isEdit ? `lssEdit_stat_${key}` : `lssQuickCreateStat_${key}`);
    if (input && stats[key]) input.value = String(stats[key] + Number(bonuses[key] || 0));
  });
  const methodSelect = getSection(isEdit ? "lssEdit_statsMethod" : "lssQuickCreateStatsMethod");
  if (methodSelect) methodSelect.value = normalizeStatsMethod(method, "standard-array");
  applyQuickDexDefaults();
  if (isEdit) applyEditFormLive(method === "roll-4d6" ? "Характеристики брошены" : "Характеристики распределены под класс");
}

function applySuggestedStatsToForm(mode = "quick") {
  const isEdit = mode === "edit";
  const className = getSection(isEdit ? "lssEdit_charClass" : "lssQuickCreateClass")?.value || "";
  const method = getSection(isEdit ? "lssEdit_statsMethod" : "lssQuickCreateStatsMethod")?.value || "standard-array";
  setStatsFields(mode, getSuggestedStatsForClass(className, method), method);
}

function rollStatsToForm(mode = "quick") {
  setStatsFields(mode, getRolledStats(), "roll-4d6");
}

function bindLssConstructorRuleButtons() {
  const quickChoice=getSection("lssQuickAsiChoice");
  if(quickChoice&&!quickChoice.dataset.linked){
    quickChoice.dataset.linked="1";
    const panel=quickChoice.closest(".lss-asi-feat-panel");
    const sync=()=>{
      panel.dataset.choice=quickChoice.value;
      for(const b of panel.querySelectorAll("[data-upgrade]")) b.setAttribute("aria-pressed",String(b.dataset.upgrade===quickChoice.value));
      getSection("lssQuickApplyAsiFeatBtn").textContent=quickChoice.value==="feat"?"Взять черту":"Повысить характеристики";
    };
    for(const b of panel.querySelectorAll("[data-upgrade]")) b.onclick=()=>{quickChoice.value=b.dataset.upgrade;sync()};
    quickChoice.closest(".filter-group").hidden=true;
    quickChoice.addEventListener("change",sync);
    sync();
  }
  const pairs = [
    ["lssQuickApplyAverageHpBtn", () => applyAverageHpToForm("quick")],
    ["lssEditApplyAverageHpBtn", () => applyAverageHpToForm("edit")],
    ["lssQuickRollHpBtn", () => rollHpGrowthToForm("quick")],
    ["lssEditRollHpBtn", () => rollHpGrowthToForm("edit")],
    ["lssQuickApplyStatsBtn", () => applySuggestedStatsToForm("quick")],
    ["lssEditApplyStatsBtn", () => applySuggestedStatsToForm("edit")],
    ["lssQuickRollStatsBtn", () => rollStatsToForm("quick")],
    ["lssEditRollStatsBtn", () => rollStatsToForm("edit")],
    ["lssQuickApplySourceBonusesBtn", () => applyQuickSourceAbilityBonuses()],
    ["lssQuickApplyAsiFeatBtn", () => applyAsiFeatToForm("quick")],
    ["lssEditApplyAsiFeatBtn", () => applyAsiFeatToForm("edit")],
    ["lssRepairDeterministicRulesBtn", () => repairLssDeterministicRules()],
  ];

  pairs.forEach(([id, handler]) => {
    const btn = getSection(id);
    if (!btn || btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", handler);
  });

  const multiToggle = getSection("lssEdit_multiclassEnabled");
  if (multiToggle && multiToggle.dataset.bound !== "1") {
    multiToggle.dataset.bound = "1";
    multiToggle.addEventListener("change", () => applyEditFormLive(multiToggle.checked ? "Мультикласс включён" : "Мультикласс выключен"));
  }

  const multiRows = getSection("lssMulticlassRows");
  if (multiRows && multiRows.dataset.bound !== "1") {
    multiRows.dataset.bound = "1";
    multiRows.addEventListener("click", (event) => {
      const remove = event.target?.closest?.("[data-lss-multiclass-remove]");
      if (!remove) return;
      remove.closest("[data-lss-multiclass-row]")?.remove();
      refreshLssMulticlassPanelSummary();
    });
    multiRows.addEventListener("change", (event) => {
      const row = event.target?.closest?.("[data-lss-multiclass-row]");
      if (!row) return;
      const classSelect = row.querySelector("[data-lss-multiclass-class]");
      const subclassSelect = row.querySelector("[data-lss-multiclass-subclass]");
      if (event.target === classSelect && subclassSelect) {
        subclassSelect.innerHTML = getLssSubclassSelectOptionsHtml(classSelect.value, "");
      }
      const tempRow = normalizeLssClassProgressionEntry({
        class_name: classSelect?.value || "",
        subclass_name: subclassSelect?.value || "",
        level: row.querySelector("[data-lss-multiclass-level]")?.value || 1,
      });
      const check = getLssMulticlassRequirementResult(LSS_STATE.profile || {}, tempRow);
      const hint = row.querySelector("[data-lss-multiclass-requirement]");
      if (hint) hint.textContent = `${check.ok ? "✓" : "!"} ${check.text || "требования не определены"}`;
      refreshLssMulticlassPanelSummary();
    });
    multiRows.addEventListener("input", refreshLssMulticlassPanelSummary);
  }

  const addMulti = getSection("lssAddMulticlassRowBtn");
  if (addMulti && addMulti.dataset.bound !== "1") {
    addMulti.dataset.bound = "1";
    addMulti.addEventListener("click", () => {
      const existing = collectLssMulticlassRowsFromDom();
      const used = new Set(existing.map((row) => row.class_id));
      const nextGuide = (getRulesClassList().length ? getRulesClassList() : LSS_CLASS_GUIDES).find((guide) => !used.has(guide.id));
      if (!nextGuide) {
        showToast("Все доступные классы уже добавлены");
        return;
      }
      const root = getSection("lssMulticlassRows");
      root?.insertAdjacentHTML("beforeend", renderLssMulticlassAdditionalRow({ class_id: nextGuide.id, class_name: nextGuide.label, level: 1 }, existing.length - 1, true));
      refreshLssMulticlassPanelSummary();
    });
  }

  const applyMulti = getSection("lssApplyMulticlassBtn");
  if (applyMulti && applyMulti.dataset.bound !== "1") {
    applyMulti.dataset.bound = "1";
    applyMulti.addEventListener("click", () => applyEditFormLive("Схема мультикласса, ячейки и ресурсы пересчитаны"));
  }

  const primaryMultiLevel = getSection("lssMultiPrimaryLevel");
  if (primaryMultiLevel && primaryMultiLevel.dataset.bound !== "1") {
    primaryMultiLevel.dataset.bound = "1";
    primaryMultiLevel.addEventListener("input", refreshLssMulticlassPanelSummary);
  }

  ["lssQuickCreateHpMode", "lssEdit_hpMode"].forEach((id) => {
    const select = getSection(id);
    if (!select || select.dataset.bound === "1") return;
    select.dataset.bound = "1";
    select.addEventListener("change", () => {
      if (select.value === "average") applyAverageHpToForm(id.includes("Edit") ? "edit" : "quick");
    });
  });

  [
    ["lssQuickFeatChoice", "lssQuick"],
    ["lssEditFeatChoice", "lssEdit"],
  ].forEach(([id, prefix]) => {
    const select = getSection(id);
    if (!select || select.dataset.featPreviewBound === "1") return;
    select.dataset.featPreviewBound = "1";
    select.addEventListener("change", () => refreshLssSelectedFeatPreview(prefix));
  });
}

function bindLssInputGuards() {
  document.querySelectorAll("input[data-lss-text]").forEach((input) => {
    if (!input || input.dataset.lssGuardBound === "1") return;
    input.dataset.lssGuardBound = "1";
    input.addEventListener("input", () => {
      const kind = input.dataset.lssText || "short";
      const before = input.value;
      const next = sanitizePlainText(before, {
        max: kind === "name" ? 60 : 80,
        allowNumbers: kind !== "name",
        allowPunctuation: true,
      });
      if (before !== next) input.value = next;
    });
  });

  document.querySelectorAll('input[type="number"]').forEach((input) => {
    if (!input || input.dataset.lssNumberBound === "1") return;
    input.dataset.lssNumberBound = "1";
    input.addEventListener("blur", () => {
      const min = input.min !== "" ? Number(input.min) : null;
      const max = input.max !== "" ? Number(input.max) : null;
      input.value = sanitizeNumericText(input.value, { min, max, fallback: min ?? 0 });
    });
  });

  const bindAutoInitiative = (dexId, initiativeId, hiddenAutoId = "") => {
    const dexInput = getSection(dexId);
    const initiativeInput = getSection(initiativeId);
    const hiddenAuto = hiddenAutoId ? getSection(hiddenAutoId) : null;
    if (!dexInput || !initiativeInput || initiativeInput.dataset.lssInitiativeBound === "1") return;
    initiativeInput.dataset.lssInitiativeBound = "1";
    initiativeInput.addEventListener("input", () => {
      initiativeInput.dataset.manual = "1";
      if (hiddenAuto) hiddenAuto.value = "0";
    });
    dexInput.addEventListener("input", () => {
      const autoValue = statMod(clampNumber(dexInput.value, 1, 30, 10));
      const previousAuto = String(initiativeInput.dataset.autoValue ?? "");
      const current = String(initiativeInput.value ?? "");
      const canAuto = initiativeInput.dataset.manual !== "1" || current === previousAuto || current === "";
      initiativeInput.dataset.autoValue = String(autoValue);
      if (canAuto) {
        initiativeInput.value = String(autoValue);
        if (hiddenAuto) hiddenAuto.value = "1";
      }
    });
  };

  bindAutoInitiative("lssQuickCreateStat_dex", "lssQuickCreateInitiative");
  bindAutoInitiative("lssEdit_stat_dex", "lssEdit_initiative", "lssEdit_initiativeAuto");
}

function reviewCreation(showStep) {
  const root=getSection("lssFinalReview");
  const kit=creationLoadout();
  const manual=getSection("lssManualGear").checked;
  const ctx=getCurrentAsiContext();
  const improvement=quickUpgrades().find(r=>r.class_id===ctx.classGuide?.id && Number(r.level)===ctx.level);
  const links=[];
  const row=(step,title,value,pending,target,pane)=>{
    links.push({step,target,pane});
    return `<button type="button" data-review="${links.length-1}" class="${pending?"pending":""}">
      <strong>${escapeHtml(title)}</strong><span>${escapeHtml(value)}</span></button>`;
  };
  const rows=[];
  const plan=refreshCreationSkills();
  const left=plan.groups.reduce((n,g)=>n+Math.max(0,g.count-g.selected.length),0);
  rows.push(row(4,"Навыки",left?"Осталось выбрать · "+left:"Владений · "+plan.sources.size,left,"#lssSkillPlan"));
  if(ctx.available) rows.push(row(4,"Улучшение · ур. "+ctx.level,improvement?.name || (improvement?"Характеристики повышены":"Выберите черту или повысьте характеристики"),!improvement,".upgrade-options"));
  const remaining=kit.spellChoices.filter(v=>v.left>0);
  if(kit.spells.length || remaining.length) rows.push(row(5,"Магия · "+kit.spells.length,
    remaining.length?"Можно добавить · "+remaining.map(v=>v.label+" ("+v.left+")").join(", "):"Открыть книгу",remaining.length,".kit-magic","magic"));
  rows.push(row(5,"Снаряжение",manual?"Вручную":kit.missing.length?"Выберите · "+kit.missing[0]:kit.inventory.length+" поз. · "+kit.gold+" зм",!manual&&kit.missing.length,".kit-gear","gear"));
  root.innerHTML=`<h4>Перед сохранением</h4><div>${rows.join("")}</div>`;
  root.onclick=e=>{
    const button=e.target.closest("[data-review]");
    if(!button)return;
    const {step,target,pane}=links[button.dataset.review];
    showStep(step);
    if(pane)getSection("lssLoadout").querySelector("button[data-pane="+pane+"]").click();
    const block=document.querySelector("#cabinet-lss "+target);
    block?.scrollIntoView({block:"center"});
    block?.querySelector("select:enabled,button:enabled")?.focus({preventScroll:true});
  };
  const optional=[ctx.available&&!improvement?"улучшение уровня":"",remaining.length?"заклинания":""].filter(Boolean);
  return optional.length?"Остались доступные варианты — "+optional.join(", ")+". Сохранить героя без них?":"";
}

function quickUpgrades(){
  return ["SelectedFeats","AppliedAsiRecords"].flatMap(id=>safeParseJsonArray(getSection("lssQuick"+id)?.value,[]));
}

function validateQuickCreateForm(onFirstError) {
  const errors = [];
  function report(id, message) {
    if (!errors.length) onFirstError?.(getSection(id));
    errors.push(message);
  }
  const name = sanitizePlainText(getSection("lssQuickCreateName")?.value || "", { max: 60, allowNumbers: false });
  const level = clampNumber(getSection("lssQuickCreateLevel")?.value, 1, 20, 1);
  const hp = clampNumber(getSection("lssQuickCreateHp")?.value, 1, 999, 10);
  const hpMax = clampNumber(getSection("lssQuickCreateHpMax")?.value, 1, 999, hp);
  const ac = clampNumber(getSection("lssQuickCreateAc")?.value, 1, 40, 10);

  if (!name) report("lssQuickCreateName", "имя без цифр и мусора");
  if (hp > hpMax) report("lssQuickCreateHp", "текущие HP не могут быть выше максимума");
  if (level < 1 || level > 20) report("lssQuickCreateLevel", "уровень должен быть 1–20");
  if (ac < 1 || ac > 40) report("lssQuickCreateAc", "КБ должна быть в разумном диапазоне");

  if (getSection("lssQuickCreateStatsMethod")?.value === "point-buy") {
    const rows = creationScores();
    const bad = rows.find(row=>row.cost === undefined);
    if (bad) report(bad.field.id, "Базовая характеристика должна быть от 8 до 15");
    else if (rows.reduce((sum,row)=>sum+row.cost,0)>27) report("lssQuickCreateStatsMethod", "На характеристики можно потратить до 27 очков");
  }
  const start=getSelectedMechanicsGuides("quick").start;
  if (start) {
    if (!hasAbilityBonuses(start.bonuses)) report("lssStartB","Выберите две разные характеристики");
    if (!start.feat_id) report("lssStartFeatChoice","Выберите стартовую черту");
    else if (startFeatList(start).slice(1).some(f=>f.feat_id===start.feat_id)) report("lssStartFeatChoice","Эта черта уже выбрана при повышении уровня");
  }
  if([...getSection("lssLanguages").querySelectorAll("select")].some(el=>!el.value)) report("lssLanguages","Выберите недостающие языки");
  const kit=creationLoadout();
  if(!getSection("lssManualGear").checked && kit?.missing.length) { if(!errors.length) getSection("lssLoadout").dataset.pane="gear"; report("lssLoadout","Снаряжение · "+kit.missing[0]); }
  const skillPlan = refreshCreationSkills();
  const missing = skillPlan?.groups.find(g=>g.selected.length < g.count && g.options.some(k=>!skillPlan.sources.has(k)));
  if (missing) report("lssSkillPlan", missing.label + " · осталось выбрать навыков — " + (missing.count-missing.selected.length));
  const expectedSourceBonuses = getCurrentSourceAbilityBonuses("quick");
  const expectedSourceKey = getSourceBonusKey("quick");
  if (hasAbilityBonuses(expectedSourceBonuses) && LSS_STATE.quickAppliedAbilityBonusRecord?.selection_key !== expectedSourceKey) {
    report("lssQuickApplySourceBonusesBtn", "Нажмите «Применить бонусы» на шаге «Навыки и бонусы»");
  }

  STAT_DEFS.forEach(({ key, label }) => {
    const score = clampNumber(getSection(`lssQuickCreateStat_${key}`)?.value, 1, 30, 10);
    if (score < 1 || score > 30) report(`lssQuickCreateStat_${key}`, `${label}: значение 1–30`);
  });

  return errors;
}

function validateEditFormData(formData = {}) {
  const errors = [];
  const name = sanitizePlainText(formData.name || "", { max: 60, allowNumbers: false });
  const level = clampNumber(formData.level, 1, 20, 1);
  const hpCurrent = clampNumber(formData.hpCurrent, 0, 999, 0);
  const hpMax = clampNumber(formData.hpMax, 1, 999, 1);

  if (!name) errors.push("укажи имя персонажа буквами");
  if (level < 1 || level > 20) errors.push("уровень должен быть 1–20");
  if (hpCurrent > hpMax) errors.push("текущие HP не могут быть выше максимума");

  STAT_DEFS.forEach(({ key, label }) => {
    const score = clampNumber(formData[`stat_${key}`], 1, 30, 10);
    if (score < 1 || score > 30) errors.push(`${label}: значение 1–30`);
  });

  return errors;
}

function bindLssClassGuideInputs() {
  bindLssConstructorDelegatedRefresh();
  syncLssChoiceSnapshot("quick");
  syncLssChoiceSnapshot("edit");
  const quickClassInput = getSection("lssQuickCreateClass");
  const quickLevelInput = getSection("lssQuickCreateLevel");
  const quickConInput = getSection("lssQuickCreateStat_con");
  const quickRaceInput = getSection("lssQuickCreateRace");
  const quickSubclassInput = getSection("lssQuickCreateSubclass");
  const quickSubraceInput = getSection("lssQuickCreateSubrace");
  const quickBackgroundInput = getSection("lssQuickCreateBackground");
  const editClassInput = getSection("lssEdit_charClass");
  const editRaceInput = getSection("lssEdit_race");
  const editSubclassInput = getSection("lssEdit_charSubclass");
  const editSubraceInput = getSection("lssEdit_subrace");
  const editLevelInput = getSection("lssEdit_level");

  if (quickClassInput && quickClassInput.dataset.classGuideBound !== "1") {
    quickClassInput.dataset.classGuideBound = "1";
    quickClassInput.addEventListener("input", () => {
      refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
      refreshLssDependentChoiceLists("quick");
      applyQuickClassDefaults();
      applyQuickDexDefaults();
      reconcileQuickSourceAbilityBonuses();
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    });
    quickClassInput.addEventListener("change", () => {
      refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
      refreshLssDependentChoiceLists("quick");
      applyQuickClassDefaults();
      applyQuickDexDefaults();
      reconcileQuickSourceAbilityBonuses();
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    });
  }

  [quickLevelInput, quickConInput, editLevelInput].forEach((input) => {
    if (!input || input.dataset.classGuideBound === "1") return;
    input.dataset.classGuideBound = "1";
    input.addEventListener("input", () => {
      refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
      refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
      refreshLssDependentChoiceLists("edit");
      applyQuickClassDefaults();
      applyQuickDexDefaults();
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    });
    input.addEventListener("change", () => {
      refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
      refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
      refreshLssDependentChoiceLists("edit");
      applyQuickClassDefaults();
      applyQuickDexDefaults();
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    });
  });


  if (quickRaceInput && quickRaceInput.dataset.raceDefaultsBound !== "1") {
    quickRaceInput.dataset.raceDefaultsBound = "1";
    const onQuickRaceChange = () => {
      reconcileQuickSourceAbilityBonuses();
      applyQuickRaceDefaults();
      syncLssChoiceSnapshot("quick");
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    };
    quickRaceInput.addEventListener("input", onQuickRaceChange);
    quickRaceInput.addEventListener("change", onQuickRaceChange);
  }


  if (quickBackgroundInput && quickBackgroundInput.dataset.backgroundChoiceBound !== "1") {
    quickBackgroundInput.dataset.backgroundChoiceBound = "1";
    const onQuickBackgroundChange = () => {
      reconcileQuickSourceAbilityBonuses();
      refreshLssSourceBonusesPanel("quick");
      refreshLssRulesProgressionPanel("quick");
      refreshLssAsiFeatPanel("quick");
    };
    quickBackgroundInput.addEventListener("input", onQuickBackgroundChange);
    quickBackgroundInput.addEventListener("change", onQuickBackgroundChange);
  }


  if (editClassInput && editClassInput.dataset.classGuideBound !== "1") {
    editClassInput.dataset.classGuideBound = "1";
    editClassInput.addEventListener("input", () => {
      refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
      refreshLssDependentChoiceLists("edit");
    });
    editClassInput.addEventListener("change", () => {
      refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
      refreshLssDependentChoiceLists("edit");
    });
  }

  if (editRaceInput && editRaceInput.dataset.raceDefaultsBound !== "1") {
    editRaceInput.dataset.raceDefaultsBound = "1";
    editRaceInput.addEventListener("input", () => refreshLssDependentChoiceLists("edit"));
    editRaceInput.addEventListener("change", () => refreshLssDependentChoiceLists("edit"));
  }

  [quickSubclassInput, quickSubraceInput, editSubclassInput, editSubraceInput].forEach((input) => {
    if (!input || input.dataset.choiceHintBound === "1") return;
    input.dataset.choiceHintBound = "1";
    input.addEventListener("change", () => {
      const mode = input.id.includes("Edit") ? "edit" : "quick";
      if (mode === "quick") reconcileQuickSourceAbilityBonuses();
      refreshLssDependentChoiceLists(mode);
      syncLssChoiceSnapshot(mode);
      refreshLssSourceBonusesPanel(mode);
      refreshLssRulesProgressionPanel(mode);
      refreshLssAsiFeatPanel(mode);
    });
  });

  refreshClassGuidePanel("lssQuickCreateClass", "lssQuickClassGuide");
  refreshClassGuidePanel("lssEdit_charClass", "lssEditClassGuide");
  applyQuickRaceDefaults();
  applyQuickDexDefaults();
  syncLssChoiceSnapshot("quick");
  syncLssChoiceSnapshot("edit");
  refreshLssSourceBonusesPanel("quick");
  refreshLssRulesProgressionPanel("quick");
  refreshLssAsiFeatPanel("quick");
  refreshLssAsiFeatPanel("edit");
}


function buildSavedProfileFromEditor() {
  const formData = collectEditFormData();
  const editErrors = validateEditFormData(formData);
  if (editErrors.length) {
    showToast(`Проверь лист: ${editErrors[0]}`);
    return null;
  }
  if (!String(formData.name || "").trim()) {
    showToast("Укажи имя персонажа перед сохранением");
    getSection("lssEdit_name")?.focus?.();
    return null;
  }
  return normalizeLssProfileForSave(applyBasicFormToProfile(formData));
}

async function saveCurrentLssProfile(options = {}) {
  if (!LSS_STATE.profile) {
    showToast("Сначала создай или загрузи персонажа");
    return;
  }
  let nextProfile = getSection("lssEditPanel") ? buildSavedProfileFromEditor() : normalizeLssProfileForSave(cloneData(LSS_STATE.profile));
  if (!nextProfile) return;

  if (options.createNew) {
    delete nextProfile.__dndTraderCharacterId;
    delete nextProfile.character_id;
    if (nextProfile.info) delete nextProfile.info.character_id;
  }

  const syncResult = await syncLssCharacterToAccount(nextProfile, { makeActive: true, createNew: Boolean(options.createNew) });
  nextProfile = normalizeLssProfileForSave(syncResult.profile || nextProfile);

  setLssData(nextProfile, { persistLocal: true, source: "manual" });
  LSS_STATE.editPanelOpen = true;
  renderLSS();
  if (options.createNew) {
    showToast(syncResult.error ? "Копия сохранена локально, но аккаунт не синхронизирован" : "Персонаж сохранён как новая копия");
  } else {
    showToast(syncResult.error ? "LSS сохранён локально, но аккаунт не синхронизирован" : "Персонаж сохранён в профиль и пул Master Room");
  }
}

function bindLssSpellCatalogActions() {
  const filters = getSection("lssBookFilters");
  if (filters && !filters.dataset.bound) {
    filters.dataset.bound = "1";
    const update = () => {
      const fields = filters.elements;
      let count = 0;
      for (const card of getSection("lssBookCards").children) {
        card.hidden = (fields.prepared.checked && !card.dataset.prepared)
          || (fields.focusOnly.checked && !card.dataset.focus)
          || (fields.circle.value !== "" && fields.circle.value !== card.dataset.level);
        if (!card.hidden) count++;
      }
      getSection("lssNoMatches").hidden = count !== 0;
    };
    filters.addEventListener("change", update);
    filters.addEventListener("reset", event => {
      event.preventDefault();
      filters.elements.circle.value = "";
      filters.elements.prepared.checked = false;
      filters.elements.focusOnly.checked = false;
      update();
    });
    update();
  }
  const search = getSection("lssSpellCatalogSearch");
  if (search && search.dataset.bound !== "1") {
    search.dataset.bound = "1";
    search.addEventListener("input", () => {
      LSS_STATE.spellCatalogQuery = search.value || "";
      clearTimeout(LSS_SPELL_SEARCH_TIMER);
      LSS_SPELL_SEARCH_TIMER = setTimeout(() => {
        const results = getSection("lssSpellCatalogResults");
        if (!results || !LSS_STATE.profile) return;
        results.innerHTML = renderParsedSpellCatalogResults(LSS_STATE.profile, LSS_STATE.spellCatalogQuery);
        bindLssSpellCatalogActions();
      }, 140);
    });
  }

  document.querySelectorAll("[data-lss-spell-add]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const ok = addCatalogSpellToProfile(btn.dataset.lssSpellAdd, btn.dataset.lssSpellPrepared === "1");
      if (!ok) return showToast("Заклинание не найдено в нашем каталоге");
      renderLSS();
      showToast(btn.dataset.lssSpellPrepared === "1" ? "Заклинание добавлено и подготовлено" : "Заклинание добавлено в книгу");
    });
  });

  document.querySelectorAll("[data-lss-spell-toggle-prepared]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      toggleProfileSpellPrepared(btn.dataset.lssSpellTogglePrepared);
      renderLSS();
    });
  });

  document.querySelectorAll("[data-lss-spell-remove]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      if (!confirm("Удалить это заклинание из книги и подготовленных?")) return;
      removeProfileSpell(btn.dataset.lssSpellRemove);
      renderLSS();
      showToast("Заклинание удалено");
    });
  });
}

function bindLssItemCatalogActions(previousSlot = "") {
  const search = getSection("lssItemCatalogSearch");
  const category = getSection("lssItemCatalogCategory");
  const results = getSection("lssItemCatalogResults");

  if (search && search.dataset.bound !== "1") {
    search.dataset.bound = "1";
    search.addEventListener("input", () => {
      LSS_STATE.itemCatalogQuery = search.value || "";
      clearTimeout(LSS_ITEM_SEARCH_TIMER);
      LSS_ITEM_SEARCH_TIMER = setTimeout(() => {
        if (!results || !LSS_STATE.profile) return;
        const replacement = document.createElement("div");
        replacement.innerHTML = renderLssItemCatalog(LSS_STATE.profile);
        const next = replacement.querySelector("#lssItemCatalogResults");
        if (next) results.innerHTML = next.innerHTML;
        bindLssItemCatalogActions(previousSlot);
      }, 120);
    });
  }

  if (category && category.dataset.bound !== "1") {
    category.dataset.bound = "1";
    category.addEventListener("change", () => {
      LSS_STATE.itemCatalogCategory = category.value || "all";
      renderLSS();
    });
  }

  document.querySelectorAll("[data-lss-item-add]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => addLssCatalogItem(btn.dataset.lssItemAdd));
  });
  const loadout = document.querySelector("#cabinet-lss .lss-loadout");
  if (loadout && !loadout.dataset.bound) {
    loadout.dataset.bound = "1";
    const buttons = loadout.querySelectorAll("[data-gear-slot]");
    const selectSlot = slot => {
      buttons.forEach(el => el.setAttribute("aria-pressed", String(el.dataset.gearSlot === slot)));
      let count = 0;
      loadout.querySelectorAll(".lss-gear-group").forEach(group => {
        let visible = 0;
        group.querySelectorAll("[data-gear-item]").forEach(card => {
          card.hidden = slot ? slot !== card.dataset.gearItem : !card.hasAttribute("data-worn");
          if (!card.hidden) visible++;
        });
        group.hidden = !visible;
        count += visible;
      });
      const empty = loadout.querySelector(".lss-no-match");
      empty.hidden = count > 0;
      empty.textContent = slot ? "В листе нет вещей для этого слота." : "Ничего не надето. Выберите слот на портрете.";
      loadout.classList.toggle("slot-selected", Boolean(slot));
      const loose = loadout.querySelector(".gear-loose");
      if (loose) loose.hidden = Boolean(slot);
      loadout.querySelector(".gear-selection").textContent = LSS_ITEM_SLOT_LABELS[slot] || "На персонаже";
      loadout.querySelector("[data-gear-slot='']").hidden = !slot;
    };
    selectSlot(previousSlot);
    buttons.forEach(button => button.addEventListener("click", () => {
      const slot = button.dataset.gearSlot;
      selectSlot(slot);
      if (window.matchMedia("(max-width: 1000px)").matches) {
        loadout.querySelector(slot ? ".lss-gear-results" : ".lss-doll").scrollIntoView({block:"start"});
      }
    }));
  }
  document.querySelectorAll("[data-lss-item-equip]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => toggleLssItemEquipped(btn.dataset.lssItemEquip));
  });
  document.querySelectorAll("[data-lss-item-attune]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => toggleLssItemAttuned(btn.dataset.lssItemAttune));
  });
  document.querySelectorAll("[data-lss-item-approve]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => toggleLssItemAutomationApproval(btn.dataset.lssItemApprove));
  });
  document.querySelectorAll("[data-lss-item-remove]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => removeLssInventoryItem(btn.dataset.lssItemRemove));
  });
  document.querySelectorAll("[data-lss-item-charge]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => adjustLssItemCharge(btn.dataset.lssItemCharge, toNumber(btn.dataset.lssItemChargeDelta, 0)));
  });
  document.querySelectorAll("[data-lss-item-apply-ac]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", applyLssCalculatedEquipmentAc);
  });
}

function bindLssActions(previousSlot) {
  const toggleImportBtn = getSection("lssToggleImportBtn");
  const toggleEditBtn = getSection("lssToggleEditBtn");
  const clearBtn = getSection("lssClearDataBtn");
  const applyBtn = getSection("lssApplyJsonBtn");
  const openFileBtn = getSection("lssOpenFileBtn");
  const fileInput = getSection("lssFileInput");
  const jsonTextarea = getSection("lssJsonTextarea");
  const saveEditBtn = getSection("lssSaveEditBtn");
  const saveNowBtn = getSection("lssSaveNowBtn");
  const saveAsNewBtn = getSection("lssSaveAsNewBtn");
  const saveAsNewBottomBtn = getSection("lssSaveAsNewBottomBtn");


  const pickImageBtn = getSection("lssPickImageBtn");
  const applyPortraitBtn = getSection("lssApplyPortraitBtn");
  const clearImageBtn = getSection("lssClearImageBtn");
  const imageFileInput = getSection("lssImageFileInput");
  const quickCreateBtn = getSection("lssQuickCreateBtn");


  if (quickCreateBtn && quickCreateBtn.dataset.bound !== "1") {
    quickCreateBtn.dataset.bound = "1";
    const formRoot = quickCreateBtn.closest(".lss-ref-starter-card");
    const panels = [...formRoot.querySelectorAll("[data-create-panel]")];
    const steps = [...formRoot.querySelectorAll("[data-create-step]")];
    const back = formRoot.querySelector("[data-create-back]");
    const next = formRoot.querySelector("[data-create-next]");
    const menu=formRoot.querySelector(".step-menu");
    menu.onclick=()=>menu.setAttribute("aria-expanded",String(menu.getAttribute("aria-expanded")!=="true"));
    let current = 0;
    function showStep(index) {
      if (!panels[index]) return;
      current = index;
      menu.setAttribute("aria-expanded","false");
      menu.innerHTML=`<span>Шаг ${index+1} из ${panels.length}</span> ${CREATION_STEPS[index][0]} ${sheetIcon("M6 9l6 6 6-6")}`;
      if(index===4) {refreshCreationSkills();refreshLssSourceBonusesPanel("quick");}
      const [, title, hint] = CREATION_STEPS[index];
      formRoot.querySelector(".lss-create-intro h3").textContent = title;
      formRoot.querySelector(".lss-create-intro p").textContent = hint;
      panels.forEach((panel, i) => { panel.hidden = i !== index; });
      if(index===1) refreshLanguages();
      if(index===5) creationLoadout();
      if(index===6){
        const hpMode=getSection("lssQuickCreateHpMode");
        if(hpMode.value==="average") applyAverageHpToForm("quick");
        else refreshCombatHelp();
        panels[index].oninput=e=>{
          if(["lssQuickCreateHp","lssQuickCreateHpMax"].includes(e.target.id)) hpMode.value="manual";
          if(e.target.id==="lssQuickCreateHitDie" && hpMode.value==="average") applyAverageHpToForm("quick");
          else refreshCombatHelp();
        };
        reviewCreation(showStep);
      }
      if(index===3) updateCreationStats();
      steps.forEach((step, i) => {
        if (i === index) step.setAttribute("aria-current", "step");
        else step.removeAttribute("aria-current");
      });
      back.hidden = index === 0;
      next.hidden = index === panels.length - 1;
      quickCreateBtn.hidden = !next.hidden;
      next.textContent = CREATION_STEPS[index + 1] ? "Далее · " + CREATION_STEPS[index + 1][0] : "Далее";
      (menu.offsetWidth?menu:steps[index]).focus({ preventScroll: true });
      formRoot.scrollIntoView({ block: "start" });
    }
    steps.forEach((step, i) => step.addEventListener("click", () => showStep(i)));
    back.addEventListener("click", () => showStep(current - 1));
    next.addEventListener("click", () => showStep(current + 1));
    quickCreateBtn.addEventListener("click", async () => {
      const quickErrors = validateQuickCreateForm(field => {
        const panel = field?.closest("[data-create-panel]");
        if (panel) showStep(panels.indexOf(panel));
        const fold=field?.closest("details");
        if(fold) fold.open=true;
        field?.focus();
      });
      if (quickErrors.length) {
        showToast(`Проверь создание: ${quickErrors[0]}`);
        return;
      }

      const warning=reviewCreation(showStep);
      if(warning && !window.confirm(warning)) return;
      const name = sanitizePlainText(getSection("lssQuickCreateName")?.value || "", { max: 60, allowNumbers: false });
      if (!name) {
        showToast("Сначала дай персонажу имя");
        getSection("lssQuickCreateName")?.focus?.();
        return;
      }

      const form = {
        name,
        charClass: getSection("lssQuickCreateClass")?.value,
        charSubclass: getSection("lssQuickCreateSubclass")?.value,
        subrace: getSection("lssQuickCreateSubrace")?.value,
        draconicAncestry: getSection("lssQuickDraconicAncestry")?.value,
        race: getSection("lssQuickCreateRace")?.value,
        level: getSection("lssQuickCreateLevel")?.value,
        background: getSection("lssQuickCreateBackground")?.value,
        alignment: getSection("lssQuickCreateAlignment")?.value,
        experience: getSection("lssQuickCreateExperience")?.value,
        statsMethod: getSection("lssQuickCreateStatsMethod")?.value,
        proficiency: getSection("lssQuickCreateProficiency")?.value,
        hpCurrent: getSection("lssQuickCreateHp")?.value,
        hpMax: getSection("lssQuickCreateHpMax")?.value || getSection("lssQuickCreateHp")?.value,
        hpTemp: getSection("lssQuickCreateHpTemp")?.value,
        hitDie: getSection("lssQuickCreateHitDie")?.value,
        hitDiceCurrent: getSection("lssQuickCreateHitDiceCurrent")?.value,
        hpMode: getSection("lssQuickCreateHpMode")?.value,
        ac: getSection("lssQuickCreateAc")?.value,
        initiative: getSection("lssQuickCreateInitiative")?.value,
        speed: getSection("lssQuickCreateSpeed")?.value,
        size: getSection("lssQuickCreateSize")?.value || "medium",
        abilityImprovements: getSection("lssQuickAppliedAsiRecords")?.value || "[]",
        skillSources: refreshCreationSkills()?.sources,
        languages: refreshLanguages(),
        loadout: creationLoadout(),
        manualGear: getSection("lssManualGear").checked,
        startingOrigin: getSelectedMechanicsGuides("quick").start,
        feats: JSON.stringify(startFeatList(getSelectedMechanicsGuides("quick").start)),
        sourceAbilityBonuses: JSON.stringify(LSS_STATE.quickAppliedAbilityBonusRecord ? [LSS_STATE.quickAppliedAbilityBonusRecord] : []),
      };
      STAT_DEFS.forEach(({ key }) => {
        form[`stat_${key}`] = getSection(`lssQuickCreateStat_${key}`)?.value;
      });

      let profile = normalizeLssProfileForSave(buildStarterProfileFromForm(form));
      const syncResult = await syncLssCharacterToAccount(profile, { makeActive: true, createNew: true });
      profile = normalizeLssProfileForSave(syncResult.profile || profile);

      setLssData(profile, { persistLocal: true, source: "manual" });
      LSS_STATE.quickAppliedAbilityBonusRecord = null;
      LSS_STATE.quickAppliedAbilityBonusKey = "";
      LSS_STATE.editPanelOpen = true;
      LSS_STATE.activeTab = "overview";
      renderLSS();
      showToast(syncResult.error ? "Персонаж создан локально, но аккаунт не синхронизирован" : "Персонаж создан и сохранён в профиль");
    });
  }

  const starter = quickCreateBtn?.closest(".lss-ref-starter-card");
  const editing = getSection("lssEditPanel");
  const controls = root => root ? JSON.stringify([...root.querySelectorAll("input,textarea,select")].map(el =>
    [el.id, el.type === "checkbox" || el.type === "radio" ? el.checked : el.value])) : "";
  const initialControls = controls(editing || starter);
  const starterChanged = () => initialControls !== controls(starter);
  const allowLeave = () => !LSS_STATE.editPanelOpen || initialControls === controls(editing)
    || window.confirm("В редакторе есть несохранённые изменения. Выйти и сбросить их?");
  const leaveSheet = () => LSS_STATE.editPanelOpen ? allowLeave() : (starter ? !starterChanged() : !LSS_STATE.profile)
    || (window.confirm("Сначала сохраните нужные изменения. Продолжить без сохранения?"));
  function startFresh() {
    clearLssData({persistLocal:false});
    Object.assign(LSS_STATE,{selectedCharacterId:"",editPanelOpen:false,importPanelOpen:false,dicePanelOpen:false,
      quickAppliedAbilityBonusRecord:null,quickAppliedAbilityBonusKey:""});
    renderLSS();
    getSection("lssQuickCreateName")?.focus();
  }
  getSection("lssNewHero")?.addEventListener("click",()=>{if(leaveSheet()) startFresh();});
  const heroes=getLssCharacterPool();
  const roster=getSection("lssRoster");
  getSection("lssRosterBtn")?.addEventListener("click",()=>roster.showModal());
  roster?.addEventListener("click",async event=>{
    const button=event.target.closest("[data-open-hero],[data-delete-hero]");
    if(!button || roster.dataset.busy) return;
    const removing=button.hasAttribute("data-delete-hero");
    const hero=heroes[button.dataset.deleteHero ?? button.dataset.openHero];
    if(!hero) return;
    const current=Number(LSS_STATE.profile?.character_id || LSS_STATE.profile?.__dndTraderCharacterId)===Number(hero.id);
    const url="/account/characters/"+Number(hero.id);
    const alert=roster.querySelector("[role=alert]");
    alert.textContent="";
    roster.dataset.busy="1";
    try {
      if(removing){
        if(!confirm(`Удалить «${hero.name}» из аккаунта вместе с листом и записями? Восстановить их нельзя.`)) return;
        await apiDelete(url);
        LSS_STATE.characterPool=getLssCharacterPool().filter(h=>h!==hero);
        if(current) { clearLocalLssRaw(); startFresh(); }
        else {
          if(Number(tryLoadFromLocal()?.character_id)===Number(hero.id)) clearLocalLssRaw();
          button.closest("article").remove(); getSection("lssRosterBtn").textContent="Мои герои · "+getLssCharacterPool().length;}
        showToast("Персонаж удалён");
        return;
      }
      if(!leaveSheet()) return;
      const {character,sheet}=await apiGet(url+"/sheet");
      const next=sheet || buildBlankProfileFromCharacter(character);
      await updateAccount({active_character_id:Number(hero.id)});
      next.character_id=next.__dndTraderCharacterId=Number(hero.id);
      Object.assign(LSS_STATE,{selectedCharacterId:String(hero.id),editPanelOpen:false,importPanelOpen:false,dicePanelOpen:false,activeTab:"overview"});
      setLssData(next,{persistLocal:true,source:"api"});
      renderLSS();
    } catch(error) {
      alert.textContent=error.message || "Не удалось выполнить действие";
    } finally {delete roster.dataset.busy;}
  });
  if (toggleImportBtn && toggleImportBtn.dataset.bound !== "1") {
    toggleImportBtn.dataset.bound = "1";
    toggleImportBtn.addEventListener("click", () => {
      LSS_STATE.importPanelOpen = !LSS_STATE.importPanelOpen;
      getSection("lssImportPanel").style.display = LSS_STATE.importPanelOpen ? "" : "none";
      if (LSS_STATE.importPanelOpen && !jsonTextarea.value) jsonTextarea.value = getPrettyRawPreview();
      toggleImportBtn.querySelector("span").textContent = LSS_STATE.importPanelOpen ? "Скрыть JSON" : "Загрузить";
      toggleImportBtn.setAttribute("aria-expanded", String(LSS_STATE.importPanelOpen));
      toggleImportBtn.setAttribute("aria-label", LSS_STATE.importPanelOpen ? "Скрыть JSON" : "Загрузить JSON");
    });
  }

  if (toggleEditBtn && toggleEditBtn.dataset.bound !== "1") {
    toggleEditBtn.dataset.bound = "1";
    toggleEditBtn.addEventListener("click", () => {
      if (!allowLeave()) return;
      if (!LSS_STATE.profile) {
        if (starterChanged() && !window.confirm("Открыть пустой лист и сбросить ввод мастера создания?")) return;
        const nextProfile = buildStarterProfileFromForm({ name: "Новый персонаж", level: 1, hpCurrent: 10, hpMax: 10, ac: 10, speed: "30" });
        setLssData(nextProfile, {persistLocal:true,source:"manual"});
      }
      LSS_STATE.editPanelOpen = !LSS_STATE.editPanelOpen;
      renderLSS();
      if (LSS_STATE.editPanelOpen) {
        setTimeout(() => {
          const panel = getSection("lssEditPanel");
          if (!panel?.contains(document.activeElement)) panel?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 0);
      }
    });
  }

  if (clearBtn && clearBtn.dataset.bound !== "1") {
    clearBtn.dataset.bound = "1";
    clearBtn.addEventListener("click", () => {
      const ok = confirm("Убрать лист с этого устройства? Сохранённый герой останется в аккаунте.");
      if (!ok) return;
      LSS_STATE.selectedCharacterId="";
      clearLssData();
      LSS_STATE.importPanelOpen = false;
      LSS_STATE.editPanelOpen = false;
      renderLSS();
      showToast("LSS-данные очищены");
    });
  }

  if (applyBtn && applyBtn.dataset.bound !== "1") {
    applyBtn.dataset.bound = "1";
    applyBtn.addEventListener("click", () => {
      const rawText = jsonTextarea?.value?.trim() || "";
      if (!rawText) {
        showToast("Вставь JSON экспорт LSS");
        return;
      }

      const parsed = tryParseJson(rawText);
      if (!parsed || typeof parsed !== "object") {
        showToast("JSON не распознан");
        return;
      }

      setLssData(parsed, { persistLocal: true, source: "manual" });
      LSS_STATE.importPanelOpen = false;
      renderLSS();
      showToast("LSS-данные загружены");
    });
  }

  if (openFileBtn && openFileBtn.dataset.bound !== "1") {
    openFileBtn.dataset.bound = "1";
    openFileBtn.addEventListener("click", () => {
      fileInput?.click();
    });
  }

  if (fileInput && fileInput.dataset.bound !== "1") {
    fileInput.dataset.bound = "1";
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;

      try {
        const text = await readFileAsText(file);
        const parsed = tryParseJson(text);

        if (!parsed || typeof parsed !== "object") {
          showToast("Файл не содержит валидный JSON");
          return;
        }

        setLssData(parsed, { persistLocal: true, source: "manual" });
        LSS_STATE.importPanelOpen = false;
        renderLSS();
        showToast("LSS-файл загружен");
      } catch (error) {
        console.error(error);
        showToast("Не удалось загрузить файл");
      } finally {
        fileInput.value = "";
      }
    });
  }

  if (saveNowBtn && saveNowBtn.dataset.bound !== "1") {
    saveNowBtn.dataset.bound = "1";
    saveNowBtn.addEventListener("click", () => saveCurrentLssProfile({ createNew: false }));
  }

  [saveAsNewBtn, saveAsNewBottomBtn].forEach((btn) => {
    if (!btn || btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => saveCurrentLssProfile({ createNew: true }));
  });

  if (saveEditBtn && saveEditBtn.dataset.bound !== "1") {
    saveEditBtn.dataset.bound = "1";
    saveEditBtn.addEventListener("click", () => saveCurrentLssProfile({ createNew: false }));
  }

  [getSection("lssDiceToggleBtn"), getSection("lssDiceToggleInlineBtn")].forEach((btn) => {
    if (!btn || btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      if (!LSS_STATE.profile) return;
      LSS_STATE.dicePanelOpen = !LSS_STATE.dicePanelOpen;
      renderLSS();
    });
  });

  document.querySelectorAll("[data-lss-roll-die]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const die = btn.dataset.lssRollDie || "d20";
      const roll = rollSelectedDie(die);
      const group = btn.closest(".lss-ref-dice-buttons");
      group.querySelectorAll("[data-lss-roll-die]").forEach((choice) => {
        choice.classList.toggle("btn-primary", choice === btn);
        choice.classList.toggle("btn-secondary", choice !== btn);
      });
      group.parentElement.querySelector(".lss-last-roll").textContent = formatSheetRoll(roll);
      showToast(`Бросок ${String(roll.type).toUpperCase()}: ${roll.result}`);
    });
  });

  [getSection("lssQuickEditBtn"), getSection("lssQuickEditBtnCompact")].forEach((quickEditBtn) => {
    if (!quickEditBtn || quickEditBtn.dataset.bound === "1") return;
    quickEditBtn.dataset.bound = "1";
    quickEditBtn.addEventListener("click", () => toggleEditBtn?.click());
  });

  document.querySelectorAll("[data-lss-hp-action]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const action = btn.dataset.lssHpAction;
      if (action === "minus") quickAdjustHp(-1);
      else if (action === "plus") quickAdjustHp(1);
      else if (action === "set") quickSetHp();
    });
  });

  const featureFilters = document.querySelector("#cabinet-lss .lss-feature-filters");
  if (featureFilters && !featureFilters.dataset.bound) {
    featureFilters.dataset.bound = "1";
    featureFilters.addEventListener("click", event => {
      const selected = event.target.closest("[data-feature-filter]");
      if (!selected) return;
      const type = selected.dataset.featureFilter;
      for (const button of featureFilters.querySelectorAll("button")) {
        button.setAttribute("aria-pressed", String(button === selected));
      }
      for (const row of featureFilters.parentElement.querySelectorAll("[data-feature-source]")) {
        row.hidden = type !== "all" && row.dataset.featureSource !== type;
      }
    });
  }

  document.querySelectorAll("[data-lss-tab]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      LSS_STATE.activeTab = btn.dataset.lssTab || "overview";
      renderLSS();
      getSection("lssTabsSection")?.querySelector('[aria-current="page"]')?.focus({ preventScroll: true });
    });
  });

  document.querySelectorAll("[data-lss-jump]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.lssJump || "";
      const target = getSection(targetId);
      if (target?.matches("details")) target.open = true;
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  document.querySelectorAll("[data-lss-jump-top]").forEach((btn) => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const section = getSection("cabinet-lss");
      const container = section?.closest?.(".modal-content");
      if (container && "scrollTo" in container) {
        container.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        section?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });

  document.querySelectorAll("[data-lss-prof-kind]").forEach((input) => {
    if (input.dataset.bound === "1") return;
    input.dataset.bound = "1";
    input.addEventListener("change", () => {
      applyEditFormLive(input.checked ? "Владение добавлено" : "Владение убрано");
    });
  });

  const entries = document.querySelector("#cabinet-lss :is(.lss-goals,.lss-journal)");
  if (entries && !entries.dataset.bound) {
    entries.dataset.bound = "1";
    if (entries.classList.contains("lss-journal")) bindSheetJournal(entries);
    entries.addEventListener("click", event => {
      const button = event.target.closest("[data-entry-edit]");
      if (!button) return;
      const key = button.dataset.entryEdit;
      if (!LSS_STATE.editPanelOpen) toggleEditBtn.click();
      requestAnimationFrame(() => {
        let input = getSection("lssEdit_" + key);
        if (key === "new-note") {
          const notes = getSection("lssEditNotes");
          input = [...notes.querySelectorAll('[data-sheet-entry^="notes-"]')].find(field => !field.value.trim());
          if (!input) {
            getSection("lssAddJournalEntry").click();
            input = notes.querySelector(".profile-grid > :last-child textarea");
          }
        }
        if (!input) return;
        input.closest("details").open = true;
        input.focus({ preventScroll: true });
        input.scrollIntoView({ block: "center", behavior: "instant" });
      });
    });
  }

  const addEntry = getSection("lssAddJournalEntry");
  if (addEntry && !addEntry.dataset.bound) {
    addEntry.dataset.bound = "1";
    addEntry.addEventListener("click", () => {
      const grid = addEntry.previousElementSibling;
      const n = Number(grid.lastElementChild.querySelector("textarea").dataset.sheetEntry.slice(6)) + 1;
      grid.insertAdjacentHTML("beforeend", entryEditor({}, "notes-" + n, "Заметка " + n));
      grid.lastElementChild.querySelector("textarea").focus();
    });
  }

  const checks = document.querySelector("#cabinet-lss .lss-skill-panel");
  if (checks && !checks.dataset.bound) {
    checks.dataset.bound = "1";
    checks.addEventListener("click", event => {
      const edit = event.target.closest("[data-edit-ranks]");
      if (edit) {
        const editing = checks.classList.toggle("editing-ranks");
        edit.setAttribute("aria-pressed", String(editing));
        edit.textContent = editing ? "Готово" : "Изменить владения";
        return;
      }
      const button = event.target.closest("[data-skill-roll]");
      if (button) rollSheetSkill(button);
    });
  }

  document.querySelectorAll("[data-lss-skill-prof]").forEach((input) => {
    if (input.dataset.bound === "1") return;
    input.dataset.bound = "1";
    input.addEventListener("change", () => {
      const skillKey = input.dataset.lssSkillProf || "";
      setSkillRank(skillKey, Number(input.value));
      document.querySelector("#cabinet-lss [data-edit-ranks]")?.click();
      document.querySelector(`[data-lss-skill-prof="${CSS.escape(skillKey)}"]`)?.focus({preventScroll:true});
    });
  });

  if (pickImageBtn && pickImageBtn.dataset.bound !== "1") {
    pickImageBtn.dataset.bound = "1";
    pickImageBtn.addEventListener("click", () => {
      imageFileInput?.click();
    });
  }

  if (imageFileInput && imageFileInput.dataset.bound !== "1") {
    imageFileInput.dataset.bound = "1";
    imageFileInput.addEventListener("change", async () => {
      const file = imageFileInput.files?.[0];
      if (!file) return;

      try {
        await handlePortraitFile(file);
      } finally {
        imageFileInput.value = "";
      }
    });
  }

  if (applyPortraitBtn && applyPortraitBtn.dataset.bound !== "1") {
    applyPortraitBtn.dataset.bound = "1";
    applyPortraitBtn.addEventListener("click", () => {
      const value = safeText(getSection("lssEdit_portrait")?.value, "").trim();

      if (!value) {
        showToast("Вставь ссылку на изображение или выбери файл");
        return;
      }

      savePortraitImmediately(value);
      showToast("Фото персонажа обновлено");
    });
  }

  if (clearImageBtn && clearImageBtn.dataset.bound !== "1") {
    clearImageBtn.dataset.bound = "1";
    clearImageBtn.addEventListener("click", () => {
      setPortraitFieldValue("");
      savePortraitImmediately("");
      showToast("Фото персонажа удалено");
    });
  }

  bindLssInputGuards();
  bindLssClassGuideInputs();
  bindLssAlignmentPickers();
  bindLssConstructorRuleButtons();
  bindLssSpellCatalogActions();
  bindLssItemCatalogActions(previousSlot);
}

// ------------------------------------------------------------
// 🎨 SMALL RENDER HELPERS
// ------------------------------------------------------------
// Editorial advice only. Never used to compute or persist character stats.
// Role, learning curve, reason, then melee / defence / magic / support / control.
const CLASS_ADVICE = {
  bard: ["Поддержка и переговоры", 3, "Выбираете, кого вдохновить и когда сохранить ячейку для контроля.", [2,2,5,5,4]],
  barbarian: ["Передняя линия", 1, "Входите в ярость и удерживайте противников рядом с собой.", [5,5,1,1,2]],
  fighter: ["Оружие и защита", 1, "Сначала освойте позицию и атаки. Стиль боя поможет специализироваться.", [5,5,1,2,2]],
  wizard: ["Магия и контроль", 5, "Нужно готовить заклинания из книги и выбирать безопасное место для колдовства.", [1,2,5,3,5]],
  druid: ["Природа и превращения", 5, "Придётся освоить и заклинания, и возможности разных звериных форм.", [3,3,5,4,5]],
  cleric: ["Поддержка и защита", 3, "Решайте, когда лечить, когда усилить союзника и какое заклинание поддерживать.", [3,4,5,5,3]],
  artificer: ["Усиление снаряжения", 4, "Подбирайте инфузии и заклинания под снаряжение отряда.", [3,4,3,4,3]],
  warlock: ["Магические атаки", 3, "Ячеек мало. Между сильными заклинаниями опирайтесь на заговоры.", [2,3,4,2,4]],
  monk: ["Мобильный ближний бой", 3, "Следите за дистанцией и решайте, когда потратить ци на атаку или защиту.", [5,3,1,1,4]],
  paladin: ["Защитник отряда", 2, "Выбирайте между усилением удара, лечением и защитой союзников.", [5,5,3,4,2]],
  rogue: ["Разведка и точные удары", 2, "Ищите возможность для скрытой атаки и оставляйте себе путь отхода.", [4,2,1,2,2]],
  ranger: ["Разведка и охота", 3, "Сочетайте атаки оружием, выбор позиции и заклинания охотника.", [4,3,3,3,3]],
  sorcerer: ["Гибкая атакующая магия", 4, "Нужно выбирать известные заклинания и распределять единицы чародейства.", [1,2,5,2,4]],
};

function classAdvicePanel(guide, subclass, level) {
  if (!guide) return "";
  const advice = CLASS_ADVICE[guide.id];
  const stats = (guide.primaryStats || []).map(key => ruleLabel(STAT_LABELS[key] || key, escapeHtml, key)).join(" ");
  const available = getSubclassUnlockLevel(guide.id);
  const features = getLssProgressionFeatures(guide, level);
  const special = subclass && level >= available ? getLssSubclassProgressionFeatures(subclass, level) : [];
  const rows = items => items.map(item => `<li><small>Ур. ${item.level}</small> ${ruleText(item.name, escapeHtml)}</li>`).join("");
  const axes = ["Ближний бой", "Защита", "Магия", "Поддержка", "Контроль"];
  return `<div class="lss-class-info">
    <div class="lss-class-heading"><h4>${ruleLabel(guide.label, escapeHtml, guide.id)}</h4>
      ${advice ? `<span>${advice[0]}</span>` : ""}</div>
    ${advice ? `<div class="lss-style-guide">
      <div><strong>Сложность освоения · ${advice[1]}/5</strong><p>${advice[2]}</p>
      <small>Ориентир для базового класса. Зависит от сборки.</small></div>
      <div>${axes.map((name,i) => `<div class="lss-class-rating"><span>${name}</span>
        <span aria-label="${advice[3][i]} из 5">${Array.from({length:5},(_,n)=>`<i class="${n < advice[3][i] ? "lit":""}"></i>`).join("")}</span></div>`).join("")}</div>
    </div>` : ""}
    <div class="lss-class-facts">${stats}<span>Кость хитов · к${escapeHtml(String(guide.hitDie))}</span></div>
    ${subclass ? `<h5>${escapeHtml(subclass.label)}</h5>
      ${level < available ? `Выбор с ${available}-го уровня` : special.length ? `<ul>${rows(special)}</ul>` : "Для этого уровня в справочнике нет описаний."}` : ""}
    ${features.length ? `<details class="lss-class-unlocks" ${level === 1 ? "open" : ""}><summary>Особенности класса до ${level}-го уровня</summary><ul>${rows(features)}</ul></details>` : ""}
  </div>`;
}

function bindClassPicker(mode) {
  const edit = mode === "edit";
  const control = getSection(edit ? "lssEdit_charClass" : "lssQuickCreateClass");
  const sub = getSection(edit ? "lssEdit_charSubclass" : "lssQuickCreateSubclass");
  const level = getSection(edit ? "lssEdit_level" : "lssQuickCreateLevel");
  const root = getSection(edit ? "lssEditPicker" : "lssQuickPicker");
  if (!root || !control || !level || !sub || root.dataset.bound) return;
  root.dataset.bound = "1";
  const cards = root.querySelector(".lss-class-cards");
  const panel = root.querySelector(".lss-class-preview");
  cards.innerHTML = [...control.options].filter(o => o.value).map(o => {
    const guide = getLssClassGuide(o.value);
    const icon = findRule(guide?.id || o.value)?.[5];
    return `<button type="button" data-pick-class="${escapeHtml(o.value)}">${icon ? sheetIcon(icon) : ""}${escapeHtml(o.text)}</button>`;
  }).join("");
  if (!edit && cards.childElementCount) control.closest(".filter-group").hidden = true;
  const update = () => {
    for (const card of cards.children) card.setAttribute("aria-pressed", String(card.dataset.pickClass === control.value));
    const guide = getLssClassGuide(control.value);
    const chosen = getLssSubclassGuide(control.value, sub.value);
    panel.innerHTML = guide ? classAdvicePanel(guide, chosen, clampNumber(level.value,1,20,1)) :
      '<p class="muted">Выберите класс, чтобы увидеть его роль, сложность и особенности.</p>';
  };
  cards.addEventListener("click", event => {
    const card = event.target.closest("[data-pick-class]");
    if (!card || card.dataset.pickClass === control.value) return;
    control.value = card.dataset.pickClass;
    control.dispatchEvent(new Event("change", { bubbles:true }));
  });
  control.addEventListener("change", update);
  sub.addEventListener("change", update);
  level.addEventListener("input", update);
  update();
}

function classPicker(mode) {
  return `<div class="lss-class-picker" id="${mode === "edit" ? "lssEditPicker" : "lssQuickPicker"}">
    <div class="lss-class-cards" role="group" aria-label="Выбор класса"></div>
    <div class="lss-class-preview" aria-live="polite"></div>
  </div>`;
}

const CREATION_STEPS = [
  ["Класс", "Кем вы хотите играть?", "Выберите стартовый уровень и сравните классы."],
  ["Происхождение", "Откуда ваш герой?", "Раса и подраса определяют врождённые особенности. Предыстория описывает жизнь до приключений."],
  ["Мировоззрение", "Чем руководствуется герой?", "Этот выбор можно отложить."],
  ["Характеристики", "Распределите характеристики", "Значения влияют на проверки, спасброски и атаки."],
  ["Навыки и бонусы", "Выберите навыки", "Название открывает подсказку. Нажмите на бонус справа, чтобы выбрать навык. Галочка отмечает выбор."],
  ["Магия и вещи","Что взять в приключение?","Нажмите на карточку, чтобы сменить выбор. Кнопка ⓘ покажет свойства предмета."],
  ["Бой", "Готовность к бою", "Проверьте стартовые значения. Поправки мастера можно внести вручную."],
];

function renderEmptyState() {
  return `
    <div class="cabinet-block lss-ref-empty-state lss-ref-create-state" style="display:block;">
      <div class="lss-ref-starter-card" style="max-width:none;">
        <button type="button" class="step-menu" aria-expanded="false">Шаги создания</button>
        <nav class="lss-create-nav" aria-label="Шаги создания персонажа">
          ${CREATION_STEPS.map(([label], index) =>
            `<button type="button" data-create-step="${index}" ${index === 0 ? 'aria-current="step"' : ""}><span>${index + 1}. </span>${label}</button>`
          ).join("")}
        </nav>
        <div class="lss-create-intro" aria-live="polite">
          <h3>${CREATION_STEPS[0][1]}</h3><p>${CREATION_STEPS[0][2]}</p>
        </div>
        <section data-create-panel="0">
<div class="lss-ref-starter-grid lss-ref-starter-grid-wide" style="align-items:start;">
          <div class="filter-group lss-ref-field-main"><label>Имя персонажа</label><input id="lssQuickCreateName" type="text" autocomplete="off" maxlength="60" data-lss-text="name" placeholder="Например: Торен"></div>
            <div class="filter-group"><label>Уровень</label><input id="lssQuickCreateLevel" ${numericInputAttrs(1, 20)} value="1"></div>
          <div class="filter-group"><label>Класс</label><select id="lssQuickCreateClass" data-lss-text="short">${getLssClassSelectOptionsHtml("")}</select></div>
          <div class="filter-group"><label>Подкласс</label><select id="lssQuickCreateSubclass" data-lss-text="short">${getLssSubclassSelectOptionsHtml("", "")}</select><div id="lssQuickSubclassHint">${renderLssSubclassHint("", "", 1)}</div></div>
        </div>
        ${classPicker("quick")}
        <details class="lss-guide-fold"><summary>Владения и подробности класса</summary>${renderLssClassGuidanceCard("", { mode: "quick" })}</details>
        </section>
        <section data-create-panel="1" hidden>
          <div class="lss-ref-starter-grid lss-ref-starter-grid-wide">
          <div class="filter-group"><label>Раса</label><select id="lssQuickCreateRace" data-lss-text="short">${getLssRaceSelectOptionsHtml("")}</select></div>
          <div class="filter-group"><label>Подраса / вариант</label><select id="lssQuickCreateSubrace" data-lss-text="short">${getLssSubraceSelectOptionsHtml("", "")}</select><div id="lssQuickSubraceHint">${renderLssSubraceHint("", "")}</div></div>
          ${renderDraconicAncestryField("lssQuickDraconicAncestry")}
          <div class="filter-group"><label>Размер</label><select id="lssQuickCreateSize">${getSizeOptionsHtml("medium")}</select><small id="lssSizeHelp"></small></div>
          <div class="filter-group"><label>Предыстория</label><select id="lssQuickCreateBackground" data-lss-text="short">${getLssBackgroundSelectOptionsHtml("")}</select></div>
        </div>

        <div id="lssLanguages" class="lss-pick-panel"></div><div id="lssStart" hidden></div>
        ${originOverview("quick")}
        </section>
        <section data-create-panel="2" hidden>
          <div class="filter-group" style="margin:0;"><label>Мировоззрение</label>${renderLssAlignmentGrid("lssQuickCreateAlignment", "")}</div>
        </section>
        <section data-create-panel="3" hidden>
${renderStatsRulePanel({ info: { statsMethod: { value: "standard-array" } } }, "quick")}

        </section>
        <section data-create-panel="4" hidden>
<div id="lssSkillPlan" tabindex="-1"></div>
${renderLssSourceBonusesPanel("quick")}        ${renderLssAsiFeatPanel("quick")}        <details class="lss-guide-fold"><summary>Особенности по уровням</summary>${renderLssRulesProgressionPanel("quick")}</details>
        </section>
        <section data-create-panel="5" hidden>
          <div class="lss-pick-panel" id="lssLoadout" tabindex="-1"></div>
          <label><input type="checkbox" id="lssManualGear"> Собрать снаряжение вручную без выдачи вещей и монет</label>
        </section>
        <section data-create-panel="6" hidden>
          <div id="lssBattleHelp"></div>
          <div class="battle-tools"><button class="btn btn-secondary" type="button" id="lssQuickApplyAverageHpBtn">Хиты по среднему</button><button class="btn btn-secondary" type="button" id="lssQuickRollHpBtn">Перебросить хиты за уровни 2+</button></div>
          <details class="lss-guide-fold"><summary>Изменить значения вручную</summary>
<div class="lss-create-numbers">            <div class="filter-group"><label>Опыт</label><input id="lssQuickCreateExperience" ${numericInputAttrs(0)} value="0"></div>
            <div class="filter-group"><label>Бонус владения</label><input id="lssQuickCreateProficiency" readonly ${numericInputAttrs(0)} value="2"></div>
            <div class="filter-group"><label>Хиты сейчас</label><input id="lssQuickCreateHp" ${numericInputAttrs(1)} value="10"></div>
            <div class="filter-group"><label>Максимум хитов</label><input id="lssQuickCreateHpMax" ${numericInputAttrs(1)} value="10"></div>
            <div class="filter-group"><label>Временные хиты</label><input id="lssQuickCreateHpTemp" ${numericInputAttrs(0)} value="0"></div>
            <div class="filter-group"><label>Кость хитов класса</label><select id="lssQuickCreateHitDie">${getHitDieOptionsHtml("d8")}</select></div>
            <div class="filter-group"><label>Кости отдыха</label><input id="lssQuickCreateHitDiceCurrent" ${numericInputAttrs(0)} value="1"></div>
            <div class="filter-group"><label>КД</label><input id="lssQuickCreateAc" ${numericInputAttrs(1)} value="10"></div>
            <div class="filter-group"><label>Инициатива <small>авто от Ловкости</small></label><input id="lssQuickCreateInitiative" type="number" inputmode="numeric" value="0" data-auto-value="0"><small class="muted">Можно править вручную.</small></div>
            <div class="filter-group"><label>Скорость, фт.</label><input id="lssQuickCreateSpeed" ${numericInputAttrs(0)} value="30"></div>
<div class="filter-group"><label>Расчёт хитов</label><select id="lssQuickCreateHpMode">${getHpModeOptionsHtml("average")}</select></div>
</div></details>
          <aside id="lssFinalReview"></aside>
        </section>
        <div class="modal-actions lss-ref-starter-actions">
          <button type="button" class="btn btn-secondary" data-create-back hidden>Назад</button>
          <button type="button" class="btn btn-primary" data-create-next>Далее · ${CREATION_STEPS[1][0]}</button>
          <button type="button" class="btn btn-success" id="lssQuickCreateBtn" hidden>Создать и сохранить</button>
        </div>
      </div>
    </div>
  `;
}

function formatSheetRoll(roll) {
  return roll ? `Последний: ${String(roll.type).toUpperCase()} → ${roll.result}` : "Выбери куб";
}

function renderSheetDice() {
  const last = LSS_STATE.lastRoll;
  const dieButtons = ["d4", "d6", "d8", "d10", "d12", "d20", "d100"];
  return `
      <div class="cart-buttons lss-ref-dice-buttons" style="display:flex; flex-wrap:wrap; gap:8px; margin-top:10px;">
        ${dieButtons.map((die) => `
          <button class="btn ${LSS_STATE.diceType === die ? "btn-primary" : "btn-secondary"}" type="button" data-lss-roll-die="${die}">
            ${die.toUpperCase()}
          </button>
        `).join("")}
      </div>
      <output class="lss-last-roll">${escapeHtml(formatSheetRoll(last))}</output>
  `;
}

function renderDiceDock() {
  if (!LSS_STATE.profile || !LSS_STATE.dicePanelOpen) return "";
  return `
    <div class="cabinet-block lss-ref-dice-dock" style="margin:10px 0 12px; position:relative; z-index:3; overflow:visible;">
      <div class="flex-between" style="gap:8px; align-items:center;">
        <div>
          <div style="font-weight:800; font-size:14px;">🎲 Кубы</div>
          <div class="muted" style="font-size:11px;">быстрый бросок без сохранения листа</div>
        </div>
        <button class="btn btn-secondary" type="button" id="lssDiceToggleInlineBtn">Скрыть</button>
      </div>
      ${renderSheetDice()}
    </div>
  `;
}

function renderSheetHeader(profile, expanded) {
  const tab = LSS_STATE.activeTab || "overview";
  if (tab === "equipment") return "";
  const hero = `<div id="lssHeroSection">${renderHero(profile)}</div>`;
  if (tab === "overview") return hero;

  const read = field => String(unwrapValue(field, "") ?? "").trim();
  const ac = read(profile.vitality?.ac);
  const hp = read(profile.vitality?.["hp-current"]);
  const max = read(profile.vitality?.["hp-max"]);
  const level = read(profile.info?.level);
  const badges = [level && `Ур. ${level}`, ac && `КД ${ac}`, hp && `ОЗ ${hp}${max ? " / " + max : ""}`]
    .filter(value => value && !value.includes("—"));
  return `<details class="lss-compact-header" ${expanded ? "open" : ""}>
    <summary><strong>${escapeHtml(read(profile.name) || "Персонаж")}</strong>
      ${badges.map(value => `<span>${escapeHtml(value)}</span>`).join("")}
    </summary>
    ${hero}
  </details>`;
}

function renderHero(profile) {
  const name = unwrapValue(profile?.name, "Без имени");
  const info = profile?.info || {};
  const vitality = profile?.vitality || {};
  const portraitUrl = getPortraitUrl(profile);
  const hpCurrent = unwrapValue(vitality["hp-current"], "—");
  const hpMax = unwrapValue(vitality["hp-max"], "—");
  const hpTemp = unwrapValue(vitality["hp-temp"], "0");
  const xp = getXpProgressData(profile);
  const spell = getSpellQuickSummary(profile);
  const deathSuccesses = Math.max(0, toNumber(unwrapValue(vitality?.deathSuccesses, 0), 0));
  const deathFails = Math.max(0, toNumber(unwrapValue(vitality?.deathFails, 0), 0));
  const conditions = joinNonEmpty([
    unwrapValue(profile?.conditions, ""),
    unwrapValue(vitality?.conditions, ""),
  ]);

  return `
    <section class="cabinet-block lss-ref-hero-card">
      <div class="lss-ref-portrait-frame">
        ${portraitUrl ? `
          <img class="lss-ref-portrait" src="${escapeHtml(portraitUrl)}" alt="${escapeHtml(String(name))}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.closest('.lss-ref-portrait-frame')?.classList.add('lss-ref-portrait-empty');" />
        ` : `<div class="lss-ref-portrait-fallback">${sheetIcon("M12 1 22 6v11l-10 6-10-6V6z M2 17 12 1l10 16H2z M2 6l10 3 10-3 M12 9v14")}</div>`}
        <button class="lss-ref-photo-btn" type="button" id="lssQuickEditBtnCompact" title="Открыть конструктор">${sheetIcon("M2 7h5l2-3h6l2 3h5v13H2z M16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0")}</button>
      </div>

      <div class="lss-ref-identity-panel">
        <div class="lss-ref-name-row">
          <h2>${escapeHtml(String(name))}</h2>
          <button class="lss-ref-edit-name" type="button" id="lssQuickEditBtn" title="Редактировать персонажа">✎</button>
        </div>
        <div class="lss-ref-level-row">
          <div class="lss-ref-level-badge"><span>Уровень</span><strong>${escapeHtml(String(unwrapValue(info?.level, "1")))}</strong></div>
          <div class="lss-ref-xp-line">
            <div class="lss-ref-xp-text">${escapeHtml(String(xp.xp))}${xp.next ? ` / ${escapeHtml(String(xp.next))} ОП` : " ОП"}</div>
            <div class="lss-ref-xp-track"><i style="width:${escapeHtml(String(xp.percent.toFixed(2)))}%;"></i></div>
          </div>
        </div>
        <div class="lss-ref-tags">
          <span>${escapeHtml(String(unwrapValue(info?.background, "—")))}</span>
          <span>${escapeHtml(String(unwrapValue(info?.charClass, "—")))}</span>
          <span>${escapeHtml(String(unwrapValue(info?.race, "—")))}</span>
          ${unwrapValue(info?.alignment, "") ? `<span>${escapeHtml(String(unwrapValue(info?.alignment, "")))}</span>` : ""}
          ${conditions ? `<span class="lss-ref-tag-warning">${escapeHtml(conditions)}</span>` : ""}
        </div>
      </div>

      <div class="lss-ref-combat-panel">
        <div class="lss-ref-combat-stat"><span>Класс защиты</span><strong>${escapeHtml(String(unwrapValue(vitality?.ac, "—")))}</strong></div>
        <div class="lss-ref-combat-stat"><span>Инициатива</span><strong>${escapeHtml(formatSigned(getInitiativeModifier(profile)))}</strong></div>
        <div class="lss-ref-combat-stat"><span>Скорость</span><strong>${escapeHtml(String(unwrapValue(vitality?.speed, "—")))}</strong></div>
        <div class="lss-ref-hp-block">
          <div class="lss-ref-hp-title">Хиты</div>
          <div class="lss-ref-hp-value">${escapeHtml(String(hpCurrent))} / ${escapeHtml(String(hpMax))}</div>
          <div class="lss-ref-hp-track"><i style="width:${escapeHtml(String(Math.max(0, Math.min(100, (toNumber(hpCurrent,0) / Math.max(1,toNumber(hpMax,1))) * 100)).toFixed(2)))}%;"></i></div>
          <div class="lss-ref-hp-actions">
            <button class="btn btn-secondary" type="button" data-lss-hp-action="minus">−1</button>
            <button class="btn btn-secondary" type="button" data-lss-hp-action="plus">+1</button>
            <button class="btn btn-secondary" type="button" data-lss-hp-action="set">✎</button>
          </div>
        </div>
        <div class="lss-ref-mini-row">
          <span>Врем. ОЗ <b>${escapeHtml(String(hpTemp))}</b></span>
          <span>СЛ <b>${escapeHtml(String(spell.saveDc))}</b></span>
          <span>Атака <b>${escapeHtml(formatSigned(spell.attack))}</b></span>
        </div>
        <div class="lss-ref-death-row">
          <span>Спасброски смерти</span>
          <span class="lss-ref-death-dots">${[0,1,2].map((i) => `<i class="${i < deathSuccesses ? "is-on" : ""}"></i>`).join("")}</span>
          <span class="lss-ref-death-dots lss-ref-death-fails">${[0,1,2].map((i) => `<i class="${i < deathFails ? "is-on" : ""}"></i>`).join("")}</span>
        </div>
      </div>
    </section>
  `;
}

function renderCombatSummary(profile) {
  const vitality = profile?.vitality || {};
  const conditions = joinNonEmpty([
    unwrapValue(profile?.conditions, ""),
    unwrapValue(vitality?.conditions, ""),
  ]);
  const deathSuccesses = unwrapValue(vitality?.deathSuccesses, 0);
  const deathFails = unwrapValue(vitality?.deathFails, 0);

  return `
    <div class="cabinet-block">
      <h3>Боевая сводка</h3>
      <div class="profile-grid">
        <div><b>Текущие хиты:</b> ${escapeHtml(String(unwrapValue(vitality["hp-current"], "—")))}</div>
        <div><b>Максимум хитов:</b> ${escapeHtml(String(unwrapValue(vitality["hp-max"], "—")))}</div>
        <div><b>Временные хиты:</b> ${escapeHtml(String(unwrapValue(vitality["hp-temp"], "0")))}</div>
        <div><b>Кость класса:</b> ${escapeHtml(String(unwrapValue(vitality["hit-die"], "—")))}</div>
        <div><b>Кости отдыха:</b> ${escapeHtml(String(unwrapValue(vitality["hp-dice-current"], "0")))}</div>
        <div><b>Бонус мастерства:</b> ${escapeHtml(formatSigned(getProficiencyBonus(profile)))}</div>
        <div><b>Пассивное восприятие:</b> ${escapeHtml(String(getPassivePerception(profile)))}</div>
        <div><b>Спасброски от смерти:</b> ${escapeHtml(String(deathSuccesses))} / ${escapeHtml(String(deathFails))}</div>
        ${
          conditions
            ? `<div><b>Состояния:</b> ${escapeHtml(conditions)}</div>`
            : ""
        }
      </div>
    </div>
  `;
}

function renderStats(profile) {
  return `
    <div class="cabinet-block">
      <h3>Характеристики и спасброски</h3>
      <div class="stats-grid">
        ${STAT_DEFS.map(({ key, label }) => {
          const score = getStatScore(profile, key);
          const mod = getStatModifier(profile, key);
          const save = getSaveModifier(profile, key);
          const profMark = hasSaveProficiency(profile, key) ? "★" : "•";

          return `
            <div class="stat-box">
              <div><b>${escapeHtml(label)}</b></div>
              <div style="font-size:20px;margin-top:4px;">${escapeHtml(formatSigned(mod))}</div>
              <div class="muted">Значение: ${escapeHtml(String(score))}</div>
              <div style="margin-top:8px;">
                ${profMark} Спасбросок: ${escapeHtml(formatSigned(save))}
              </div>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

function renderSkills(profile) {
  return `
    <div class="cabinet-block">
      <h3>Навыки</h3>
      <div class="profile-grid">
        ${STAT_DEFS.map(({ key, label }) => {
          const skills = getSkillsByStat(profile, key);
          return `
            <div class="lss-rich-block">
              <h4 style="margin-bottom:8px;">${escapeHtml(label)}</h4>
              ${
                skills.length
                  ? skills
                      .map(([skillKey]) => {
                        const skillLabel = SKILL_LABELS[skillKey] || capitalizeRu(skillKey);
                        const value = getSkillModifier(profile, skillKey);
                        const profMark = isSkillProficient(profile, skillKey) ? "★" : "•";
                        return `
                          <div style="margin-bottom:6px;">
                            ${profMark} ${renderSkillLabel(skillKey, escapeHtml, formatSigned(value), getSkillBaseStat(skillKey, profile), skillLabel)}:
                            <strong>${escapeHtml(formatSigned(value))}</strong>
                          </div>
                        `;
                      })
                      .join("")
                  : `<div class="muted">Нет навыков на этой характеристике.</div>`
              }
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

const ATTACK_ICON = "M3 3l5 1 11 12-3 3L4 8Z M14 20l6-6 M18 18l4 4 M14 7l3-3 4-1-1 5-3 3 M10 15l-4 4 M4 14l6 6 M6 18l-4 4";

function renderWeapons(profile) {
  const weapons = Array.isArray(profile?.weaponsList) ? profile.weaponsList : [];

  return `
    <div class="cabinet-block lss-attacks">
      <h4>Атаки <span class="muted">${weapons.length}</span></h4>
      ${
        weapons.length
          ? `
            <div class="lss-attack-list">
              ${weapons
                .map((weapon) => {
                  const name = normalizeWeaponName(weapon);
                  const dmg = normalizeWeaponDamage(weapon);
                  const mod = weaponAttackBonus(profile, weapon);
                  const notes = unwrapValue(weapon?.notes, "");
                  const ability = String(weapon?.ability || "").toUpperCase();

                  return `
                    <article class="lss-attack-card">
                      <div>
                        <strong>${sheetIcon(ATTACK_ICON)} ${escapeHtml(String(name))}</strong>
                        <div class="muted">${[
                          ability && (STAT_LABELS[ability.toLowerCase()] || ability),
                          weapon?.isProf && "Владение",
                        ].filter(Boolean).map(escapeHtml).join(" · ")}</div>
                      </div>
                      <div><small>Атака</small><b>${escapeHtml(formatSigned(mod))}</b></div>
                      <div><small>Урон</small><b>${ruleText(String(dmg), escapeHtml)}</b></div>
                      ${notes ? `<p class="muted">${ruleText(String(notes), escapeHtml)}</p>` : ""}
                    </article>
                  `;
                })
                .join("")}
            </div>
          `
          : `<p>В листе пока нет записанных атак.</p>`
      }
    </div>
  `;
}

function renderFeatures(profile) {
  const compiled = profile?.__lssCompiled || compileLssRuntimeProfile(profile, profile?.__lssRoot || null);
  const progression = compiled?.progression || {};
  const sources = {
    class: ["Класс", "M12 2 3 6v5q0 7 9 11 9-4 9-11V6Z M12 2v20"],
    subclass: ["Подкласс", "M12 22V10L5 3M12 10l7-7M3 9V2h7M14 2h7v7"],
    race: ["Раса", "M20 3C8 3 2 9 5 19c11 3 15-6 15-16ZM3 22 15 9"],
    subrace: ["Подраса", "M12 22V12Q2 12 2 3Q12 3 12 12Q12 3 22 3Q22 12 12 12"],
    feat: ["Выбранные черты", LSS_TAB_DEFS.find(tab => tab.key === "abilities").icon],
  };
  const rows = [];
  function addFeature(type, source, name, level, descriptions) {
    if (!name) return;
    const body = [...new Set(descriptions.filter(text => typeof text === "string" && text.trim() && text !== name))];
    rows.push({ type, source, name, level, body });
  }
  for (const feature of progression.class_features || []) {
    addFeature("class", feature.source_name, feature.name, feature.level, [feature.raw]);
  }
  for (const feature of progression.subclass_features || []) {
    addFeature("subclass", feature.source_name, feature.name, feature.level, [feature.raw]);
  }
  for (const feat of progression.feats || []) {
    addFeature("feat", "", feat.name, feat.level, (feat.effects || []).map(effect => effect.raw || effect.name));
  }
  const references = [];
  const shownBonuses = new Set();
  for (const effect of compiled?.combat?.source_effects?.all || []) {
    if (!["race", "subrace"].includes(effect.source_type)) continue;
    if (effect.type?.endsWith("_candidate") || ["guess", "low", "display_only"].includes(effect.confidence)) {
      references.push(effect);
      continue;
    }
    const stat = STAT_LABELS[effect.ability];
    let name = effect.name;
    if (stat && effect.type === "ability_bonus" && Number.isFinite(effect.value)) {
      const key = JSON.stringify([effect.source_type, effect.source_id, effect.ability, effect.value, effect.level, effect.raw]);
      if (shownBonuses.has(key)) continue;
      shownBonuses.add(key);
      name = `${stat} ${formatSigned(effect.value)}`;
    }
    addFeature(effect.source_type, effect.source_name, name, effect.level, [effect.raw]);
  }

  const filters = [["all", "Все", rows.length]];
  for (const [type, [label]] of Object.entries(sources)) {
    const count = rows.filter(row => row.type === type).length;
    if (count) filters.push([type, label, count]);
  }
  return `<section class="cabinet-block lss-features">
    <h4>Черты и особенности</h4>
    ${filters.length > 2 ? `<div class="lss-feature-filters" role="group" aria-label="Источник особенности">
      ${filters.map(([type, label, count]) => `<button type="button" data-feature-filter="${type}" aria-pressed="${type === "all"}">${label} <b>${count}</b></button>`).join("")}
    </div>` : ""}
    <div class="lss-feature-list">
      ${rows.map(({type, source, name, level, body}) => {
        const [label, icon] = sources[type];
        const origin = type === "feat" ? "Выбранная черта" : label;
        const caption = [origin, source && source !== type && source !== origin ? source : "", Number(level) > 0 ? "Ур. " + level : ""].filter(Boolean).join(" · ");
        const heading = `<span class="lss-feature-icon">${sheetIcon(icon)}</span>
          <span><strong>${escapeHtml(String(name))}</strong><small>${escapeHtml(caption)}</small></span>`;
        return body.length
          ? `<details data-feature-source="${type}"><summary>${heading}</summary>${body.map(text => `<p>${ruleText(text, escapeHtml)}</p>`).join("")}</details>`
          : `<div data-feature-source="${type}" class="lss-feature-line">${heading}</div>`;
      }).join("") || "<p>В листе нет распознанных особенностей.</p>"}
    </div>
    ${references.length ? `<details class="lss-lineage-reference">
      <summary>Справка о происхождении · ${references.length}</summary>
      <p>В описании расы встречаются эти сведения. Часть из них может относиться к другим подрасам.</p>
      ${references.map(effect => `<p><strong>${escapeHtml(effect.source_name || sources[effect.source_type][0])}</strong> · ${ruleText(effect.raw || effect.name || "", escapeHtml)}</p>`).join("")}
    </details>` : ""}
  </section>`;
}

function renderPersonality(profile) {
  const portrait = getPortraitUrl(profile);
  const identity = ["race", "charClass"].map(key => unwrapValue(profile.info?.[key], "")).filter(Boolean).join(" · ");
  const appearance = [
    ["age", "Возраст"], ["height", "Рост"], ["weight", "Вес"],
    ["eyes", "Глаза"], ["skin", "Кожа"], ["hair", "Волосы"],
  ].map(([key, label]) => {
    const value = unwrapValue(profile?.subInfo?.[key], "—");
    return `<div><dt>${label}</dt><dd>${escapeHtml(String(value ?? "").trim() || "—")}</dd></div>`;
  }).join("");

  const traits = [["ideals", "Идеалы"], ["bonds", "Привязанности"], ["flaws", "Слабости"]]
    .map(([key, label]) => `<div><dt>${label}</dt><dd>${renderSheetText(sheetEntry(profile, key), "—")}</dd></div>`)
    .join("");

  return `<div class="lss-personality">
    <section class="cabinet-block">
      ${portrait ? `<div class="lss-story-portrait"><img alt="" src="${escapeHtml(portrait)}">
        ${identity ? `<span>${escapeHtml(identity)}</span>` : ""}</div>` : ""}
      <h4>${sheetIcon("M3 12Q12 -1 21 12Q12 25 3 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0")}Внешность</h4>
      <dl class="lss-appearance-facts">${appearance}</dl>
      ${renderSheetText(sheetEntry(profile, "appearance"), "")}
    </section>
    <section class="cabinet-block">
      <h4>${sheetIcon("M12 21 3 12C-2 4 8 1 12 7c4-6 14-3 9 5Z")}Характер</h4>
      ${renderSheetText(sheetEntry(profile, "personality"), "")}
      <dl class="lss-trait-list">${traits}</dl>
    </section>
    <section class="cabinet-block lss-life-story">
      <h4>${sheetIcon(LSS_TAB_DEFS.find(tab => tab.key === "spells").icon)}Предыстория</h4>
      ${unwrapValue(profile.info?.background, "") ? `<p class="lss-origin">${escapeHtml(String(unwrapValue(profile.info.background, "")))}</p>` : ""}
      ${renderSheetText(sheetEntry(profile, "background"), "Предыстория не заполнена.")}
    </section>
  </div>`;
}

function renderSheetText(value, fallback) {
  const content = renderRichText(value, fallback);
  const doc = extractTipTapDoc(value);
  const plain = doc ? getRichTextPlainLines(doc).join(" ") : String(unwrapValue(value, ""));
  if (plain.length <= 420) return content;
  const preview = plain.trim().slice(0, 160).replace(/\s+\S*$/, "");
  return `<details class="lss-sheet-text">
    <summary><span>${escapeHtml(preview)}…</span><b>Читать полностью ▾</b><b>Свернуть ▴</b></summary>
    ${content}
  </details>`;
}

function renderAlliesAndGoals(profile) {
  function panel(key, editor, title, icon, prompt) {
    const value = sheetEntry(profile, key);
    const filled = entryPlainText(value).trim().length > 0;
    return `<section class="cabinet-block lss-goal-${key}">
      <header>
        <h4>${sheetIcon(icon)}${title}</h4>
        <button type="button" class="btn btn-secondary" data-entry-edit="${editor}"
          aria-label="${filled ? "Изменить" : "Добавить"} · ${title}">
          ${filled ? sheetIcon("M4 16 17 3l4 4L8 20l-5 1z M14 6l4 4") : "+ Добавить"}
        </button>
      </header>
      <div class="lss-goal-body">${filled ? renderSheetText(value, "") : `<p class="muted">${prompt}</p>`}</div>
    </section>`;
  }
  return `<div class="lss-goals">
    ${panel("quests", "goals", "Мои цели", LSS_TAB_DEFS.find(tab => tab.key === "goals").icon,
      "Чего хочет добиться персонаж? Запишите ближайшую цель и первый шаг.")}
    <div class="lss-goal-side">
      ${panel("allies", "allies", "Союзники и организации", "M12 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M1 21a7 7 0 0 1 14 0M16 5a4 4 0 0 1 0 8M17 15q5 1 5 6",
        "Кто готов помочь вашему персонажу?")}
    </div>
  </div>`;
}

const LSS_TAB_DEFS = [
  { key: "overview", label: "Обзор", icon: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6Z M12 2v20" },
  { key: "attacks", label: "Атаки", icon: ATTACK_ICON },
  { key: "equipment", label: "Снаряжение", icon: "M8 3Q12 10 16 3l6 4-3 5-2-1v10H7V11l-2 1-3-5Z" },
  { key: "spells", label: "Заклинания", icon: "M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15" },
  { key: "abilities", label: "Черты", icon: "M12 2l3 7 7 3-7 3-3 7-3-7-7-3 7-3Z" },
  { key: "skills", label: "Навыки", icon: "M3 5h18M3 12h18M3 19h18M8 2v6m8 1v6m-9 1v6" },
  { key: "personality", label: "Личность", icon: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21a8 7 0 0 1 16 0Z" },
  { key: "goals", label: "Цели", icon: "M20 12a8 8 0 1 1-8-8M16 12a4 4 0 1 1-4-4M12 12 22 2m-5 0v5h5" },
  { key: "notes", label: "Заметки", icon: "M5 3h14v18H5Z M8 8h8M8 12h8M8 16h5" },
];


function renderStatsCompact(profile) {
  return `
    <div class="cabinet-block" style="padding:12px;">
      <div class="flex-between" style="align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
        <h4 style="margin:0;">Характеристики</h4>
        <div class="muted" style="font-size:12px;">Бонус мастерства <strong>${escapeHtml(formatSigned(getProficiencyBonus(profile)))}</strong></div>
      </div>
      <div class="lss-ability-cards">
        ${STAT_DEFS.map(({ key, label }) => {
          const score = getStatScore(profile, key);
          const mod = getStatModifier(profile, key);
          const save = getSaveModifier(profile, key);
          const profMark = hasSaveProficiency(profile, key) ? "★" : "•";

          return `
            <div class="stat-box">
              <strong>${ruleLabel(label, escapeHtml, key)}</strong>
              <div class="lss-ability-values">
                <b>${escapeHtml(String(score))}</b>
                <span title="Модификатор">${escapeHtml(formatSigned(mod))}</span>
              </div>
              <small class="muted">${profMark} Спасбросок ${escapeHtml(formatSigned(save))}</small>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}


function renderSkillRow(profile, key, stat) {
  const name = SKILL_LABELS[key] || key;
  const rank = Number(profile.skills?.[key]?.isProf || 0);
  const source = profile.skills?.[key]?.source;
  const bonus = formatSigned(getSkillModifier(profile, key));
  const ranks = ["Нет владения", "Владение", "Компетентность"];
  return `<div class="lss-skill-choice" data-rank="${rank}">
    <div>${renderSkillLabel(key, escapeHtml, bonus, stat, name)}
      ${rank && source ? `<small>${escapeHtml(getProficiencySourceLabel(source))}</small>` : ""}
    </div>
    <span class="lss-rank">${rank ? ranks[rank] : ""}</span>
    <select aria-label="Владение навыком ${escapeHtml(name)}" data-lss-skill-prof="${escapeHtml(key)}">
      ${ranks.map((label, index) => `<option value="${index}" ${index === rank ? "selected" : ""}>${label}</option>`).join("")}
    </select>
    <strong>${bonus}</strong>
    <button type="button" class="btn btn-secondary" data-skill-roll="${escapeHtml(key)}" aria-label="Бросить d20 · ${escapeHtml(name)} ${bonus}">d20</button>
  </div>`;
}

function renderSkillsFlat(profile) {
  const groups = new Map();
  for (const key of Object.keys(SKILL_BASE_STATS)) {
    const stat = getSkillBaseStat(key, profile) || SKILL_BASE_STATS[key];
    if (!groups.has(stat)) groups.set(stat, []);
    groups.get(stat).push(key);
  }
  return `<div class="lss-skill-panel">
    <div class="cabinet-block lss-check-controls">
      <h4>Навыки · ${Object.keys(SKILL_BASE_STATS).length}</h4>
      <span>Мастерство ${formatSigned(getProficiencyBonus(profile))}</span>
      <button type="button" class="btn btn-secondary" aria-pressed="false" data-edit-ranks>Изменить владения</button>
      <select name="rollMode" aria-label="Режим броска">
        <option value="normal">Обычный</option><option value="high">Преимущество</option><option value="low">Помеха</option>
      </select>
    </div>
    <div class="lss-skill-options">
      ${Array.from(groups, ([stat, keys]) => `<section class="cabinet-block">
        <h4>${ruleLabel(STAT_LABELS[stat] || stat, escapeHtml, stat)} ${formatSigned(getStatModifier(profile, stat))}</h4>
        ${keys.map(key => renderSkillRow(profile, key, stat)).join("")}
      </section>`).join("")}
      ${renderPassiveSenses(profile)}
    </div>
  </div>`;
}

function renderPassiveSenses(profile) {
  return `
    <div class="cabinet-block" style="padding:12px; min-height:auto;">
      <h4 style="margin:0 0 10px 0;">Пассивные чувства</h4>
      <div class="lss-skill-stack" style="gap:6px;">
        <div class="lss-inline-row" style="padding:8px 10px;"><span>Восприятие</span><strong>${escapeHtml(String(getPassivePerception(profile)))}</strong></div>
        <div class="lss-inline-row" style="padding:8px 10px;"><span>Проницательность</span><strong>${escapeHtml(String(getPassiveInsight(profile)))}</strong></div>
        <div class="lss-inline-row" style="padding:8px 10px;"><span>Анализ</span><strong>${escapeHtml(String(getPassiveInvestigation(profile)))}</strong></div>
      </div>
    </div>
  `;
}


function renderStatesAndResources(profile) {
  const vitality = profile?.vitality || {};
  const conditions = joinNonEmpty([
    unwrapValue(profile?.conditions, ""),
    unwrapValue(vitality?.conditions, ""),
  ]);
  const coins = parseCoins(profile);

  return `
    <div class="cabinet-block" style="padding:12px; min-height:auto;">
      <h4 style="margin:0 0 10px 0;">Ресурсы и состояния</h4>
      <div class="lss-rest-dice">
        <div class="stat-box lss-mini-box"><div class="muted">Кость класса</div><div style="font-size:16px;font-weight:800;">${escapeHtml(String(unwrapValue(vitality["hit-die"], "—")))}</div></div>
        <div class="stat-box lss-mini-box"><div class="muted">Кости отдыха</div><div style="font-size:16px;font-weight:800;">${escapeHtml(String(unwrapValue(vitality["hp-dice-current"], "0")))}</div></div>
      </div>
      ${(conditions || coins) ? `
        <div class="trader-meta" style="margin-top:10px; gap:6px;">
          ${conditions ? `<span class="meta-item">⚠️ ${escapeHtml(conditions)}</span>` : ""}
          ${coins ? Object.entries(coins).filter(([, value]) => String(value || "").trim()).map(([key, value]) => `<span class="meta-item">${escapeHtml(String(key).toUpperCase())}: ${escapeHtml(String(value))}</span>`).join("") : ""}
        </div>
      ` : ``}
    </div>
  `;
}


function renderProfAndLanguages(profile) {
  return `
    <div class="cabinet-block" style="padding:12px; min-height:auto;">
      <h4 style="margin:0 0 10px 0;">Владения и языки</h4>
      <div class="lss-rich-block" style="padding:10px 12px;">${renderRichText(sheetEntry(profile, "prof"), "Не заполнено")}</div>
    </div>
  `;
}


function renderSlotCount(slot) {
  return `<div class="lss-slot-count">
    <strong>${escapeHtml(String(Math.max(0, slot.total - slot.filled)))} / ${escapeHtml(String(slot.total))}</strong>
    ${Number.isInteger(slot.total) && slot.total > 0 && slot.total <= 9 ? `<span aria-hidden="true">${Array.from({ length: slot.total }, (_, i) => `<i class="${i < slot.total - slot.filled ? "available" : ""}"></i>`).join("")}</span>` : ""}
  </div>`;
}

function renderSheetResources(profile) {
  const slots = getSpellSlots(profile);
  return `
        ${slots.length ? `<section class="cabinet-block lss-overview-slots">
          <h4>Ячейки заклинаний</h4>
          <div>${slots.map(slot => `<div>${escapeHtml(String(slot.level))}-й круг ${renderSlotCount(slot)}</div>`).join("")}</div>
        </section>` : ""}
        ${renderStatesAndResources(profile)}
  `;
}

function renderOverviewTab(profile) {
  return `
    <div class="lss-ref-overview-grid">
      <div class="lss-ref-overview-main">
        ${renderStatsCompact(profile)}
        ${renderPassiveSenses(profile)}
        ${renderProfAndLanguages(profile)}
        ${renderLssImportAuditPanel(profile)}
      </div>
      <aside class="lss-ref-overview-side">
        ${renderSheetResources(profile)}
      </aside>
    </div>
  `;
}

function renderLssTabs() {
  const active = LSS_STATE.activeTab || "overview";
  return `
    <nav class="cabinet-block lss-ref-tabs" aria-label="Разделы листа персонажа">
      ${LSS_TAB_DEFS.map((tab) => `
        <button class="lss-ref-tab ${tab.key === active ? "active" : ""}" type="button" data-lss-tab="${escapeHtml(tab.key)}" aria-current="${tab.key === active ? "page" : "false"}">
          <span class="lss-ref-tab-icon">${sheetIcon(tab.icon)}</span>
          <span>${escapeHtml(tab.label)}</span>
        </button>
      `).join("")}
    </nav>
  `;
}

function renderActiveLssTab(profile) {
  const active = LSS_STATE.activeTab || "overview";
  switch (active) {
    case "attacks":
      return `
        <div class="lss-battle">
          <div class="lss-battle-main">
            ${renderWeapons(profile)}
            <details class="cabinet-block lss-attacks">
              <summary>Боевые заметки</summary>
              <div class="lss-rich-block">${renderRichText(sheetEntry(profile, "attacks"), "Нет дополнительных заметок по атакам.")}</div>
            </details>
          </div>
          <aside class="lss-battle-side">
            ${renderSheetResources(profile)}
            ${renderPersonalEntry(profile, "custom-conditions", "Свои состояния и условия")}
          </aside>
        </div>
      `;
    case "skills":
      return `
        ${renderSkillsFlat(profile)}
        ${renderPersonalEntry(profile, "custom-skills", "Свои навыки")}
      `;
    case "abilities":
      return `${renderFeatures(profile)}
        ${renderPersonalEntry(profile, "features", "Свои особенности")}
        ${renderPersonalEntry(profile, "traits", "Свои черты")}`;
    case "equipment":
      return renderEquipment(profile);
    case "personality":
      return renderPersonality(profile);
    case "goals":
      return renderAlliesAndGoals(profile);
    case "notes":
      return renderNotes(profile);
    case "spells":
      return `
        ${renderSpellcasting(profile)}
        ${renderPersonalEntry(profile, "custom-spells", "Свои заклинания")}
        ${renderSpellCards(profile)}
      `;
    case "overview":
    default:
      return renderOverviewTab(profile);
  }
}

function parseCoins(profile) {
  const coins = {
    mm: unwrapValue(profile?.coins?.mm, ""),
    sm: unwrapValue(profile?.coins?.sm, ""),
    zm: unwrapValue(profile?.coins?.zm, ""),
    em: unwrapValue(profile?.coins?.em, ""),
    pm: unwrapValue(profile?.coins?.pm, ""),
  };

  const hasAny = Object.values(coins).some((value) => String(value || "").trim());
  return hasAny ? coins : null;
}

function getLssItemCatalogCategories() {
  const counts = new Map();
  getLssItemCatalogIndex().entries.forEach((item) => {
    const key = item.ui_category || "Остальное";
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0], "ru"));
}

function searchLssItemCatalog(query = LSS_STATE.itemCatalogQuery, category = LSS_STATE.itemCatalogCategory, limit = LSS_STATE.itemCatalogLimit) {
  const normalizedQuery = normalizeGuideLookup(query);
  return getLssItemCatalogIndex().entries
    .filter((item) => category === "all" || item.ui_category === category)
    .filter((item) => {
      if (!normalizedQuery) return true;
      const haystack = normalizeGuideLookup([
        item.name,
        item.en_name,
        item.ui_category,
        item.display_group,
        item.item_subtype,
        item.rarity_display,
        ...(item.tags || []),
      ].join(" "));
      return haystack.includes(normalizedQuery);
    })
    .slice(0, limit || 36);
}

function renderLssItemSourceBadges(source, instance = null) {
  const badges = [
    source?.rarity_display || source?.rarity,
    source?.ui_category !== "Остальное" && source?.ui_category,
    source?.display_group !== "Предмет" && source?.display_group,
    source?.attunement_required ? "Требует настройки" : "",

    instance?.attuned ? "Настроено" : "",
  ].filter(Boolean);
  return [...new Set(badges)].map((label) => `<span class="meta-item">${escapeHtml(label)}</span>`).join("");
}

function renderCardDescription(text, title = "Описание предмета") {
  if (!text) return "";
  const body = `<p class="lss-card-description">${escapeHtml(String(text))}</p>`;
  return String(text).length > 160 ? `<details><summary>${escapeHtml(title)}</summary>${body}</details>` : body;
}

const gearIcons = {
  head: "M3 16v-5a9 9 0 0 1 18 0v5l-6 5v-8l5-3H4l5 3v8Z",
  cloak: "M9 3h6l6 18-9-3-9 3Z M9 3q3 8 6 0",
  body: "M8 3Q12 10 16 3l6 4-3 5-2-1v10H7V11l-2 1-3-5Z",
  hands: "M7 21l-5-9 2-1 4 3V4h3v7-9h3v9-7h3v8-5h3v9l-3 5Z",
  belt: "M2 8h20v8H2Z M9 6h6v12H9Z M12 12h4",
  feet: "M6 3h10v11l5 3v4H4v-5l2-4Z M6 7h10",
  neck: "M4 3q0 8 8 11 8-3 8-11 M12 14l4 4-4 4-4-4Z",
  main_hand: ATTACK_ICON,
  off_hand: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6Z M12 2v20",
  ring: "M8 9a7 7 0 1 0 8 0 M7 5l3-3h4l3 3-5 6Z",
  accessory: "M12 2l3 7 7 3-7 3-3 7-3-7-7-3 7-3Z"
};

function renderLoadout(profile, inventory) {
  const size = normalizeSizeKey(unwrapValue(profile.info?.size, "medium"));
  const limit = getStatScore(profile, "str") * 15 * ({tiny:.5, large:2, huge:4, gargantuan:8}[size] || 1);
  let weight = 0, missing = 0;
  for (const item of inventory) {
    const source = getLssInventoryItemSource(item);
    const lb = item.weight_lb ?? item.weight?.lb ?? source?.weight?.lb ?? source?.weight_lb;
    if (lb == null || String(lb).trim() === "" || !Number.isFinite(Number(lb)) || Number(lb) < 0) missing++;
    else weight += Number(lb) * item.quantity;
  }
  const slots = Object.keys(gearIcons);
  const portrait = getPortraitUrl(profile);
  const slotButton = key => {
    const worn = inventory.filter(item => item.slot === key && item.equipped);
    const names = worn.map(item => item.name).join(", ");
    return `<button type="button" class="gear-slot${names ? " is-worn" : ""}" data-gear-slot="${key}" aria-pressed="false" title="${escapeHtml(names || "Свободно")}">
      ${sheetIcon(gearIcons[key])}<span>${LSS_ITEM_SLOT_LABELS[key]}</span>${names ? `<b>${escapeHtml(names)}</b>` : ""}
    </button>`;
  };
  return `<section class="cabinet-block lss-worn">
    <div class="lss-doll">
      <div>${slots.slice(0,6).map(slotButton).join("")}</div>
      <div class="gear-portrait">${portrait ? `<img alt="" src="${escapeHtml(portrait)}" referrerpolicy="no-referrer">` : sheetIcon("M12 2 3 6v5q0 7 9 11 9-4 9-11V6Z")}
      </div>
      <div>${slots.slice(6).map(slotButton).join("")}</div>
      <strong class="gear-name">${escapeHtml(String(unwrapValue(profile.name,"Персонаж")))}</strong>
    </div>
    <div class="gear-load"><strong>Вес вещей · ${missing ? "от " : ""}${weight.toLocaleString("ru-RU",{maximumFractionDigits:3})} / ${limit} фнт.</strong>
    ${limit > 0 ? `<progress value="${Math.min(weight,limit)}" max="${limit}" aria-label="Загрузка"></progress>` : ""}
    <small>Базовый предел по Силе и размеру${missing ? ` · Вес неизвестен: ${missing} поз.` : ""}${weight > limit ? " · Предел превышен" : ""}</small></div>
  </section>`;
}

function renderLssStructuredInventory(inventory) {
  if (!inventory.length) {
    return "";
  }
  function renderItem(instance) {
      const source = getLssInventoryItemSource(instance);
      const rarity = String(source?.rarity || "common").toLowerCase().replace(/[^a-z]/g, "");
      const active = isLssItemEffectActive(instance, source);
      const passiveCount = normalizeArray(source?.mechanics?.passives || []).length;
      const actionCount = normalizeArray(source?.mechanics?.granted_actions || []).length;
      const bonusCount = normalizeArray(source?.mechanics?.bonuses || []).length;
      return `<article data-rarity="${rarity}" ${instance.equipped ? "data-worn" : ""} data-gear-item="${escapeHtml(instance.slot)}" class="lss-rich-block" style="padding:10px 12px; border-color:${active ? "rgba(117,203,198,.35)" : "rgba(255,255,255,.08)"};">
        <div class="lss-gear-head">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;"><strong>${escapeHtml(instance.name)}${instance.quantity > 1 ? ` ×${instance.quantity}` : ""}</strong><span class="muted gear-item-slot">${escapeHtml(LSS_ITEM_SLOT_LABELS[instance.slot] || instance.slot)}</span></div>
            <div class="trader-meta" style="gap:5px; margin-top:6px;">${renderLssItemSourceBadges(source, instance)}</div>
          </div>
          <div class="lss-gear-actions">
            ${source?.equip?.equippable || source?.weapon || source?.armor || source?.attunement_required ? `<button class="btn btn-secondary" type="button" data-lss-item-equip="${escapeHtml(instance.instance_id)}">${instance.equipped ? "Снять" : "Экипировать"}</button>` : ""}
            ${source?.attunement_required ? `<button class="btn btn-secondary" type="button" data-lss-item-attune="${escapeHtml(instance.instance_id)}">${instance.attuned ? "Снять настройку" : "Настроиться"}</button>` : ""}
            ${lssItemRequiresParserReview(source) ? `<button class="btn btn-secondary" type="button" data-lss-item-approve="${escapeHtml(instance.instance_id)}">${instance.automation_approved ? "Отключить автоматику" : "Подтвердить механику"}</button>` : ""}
            <button class="btn btn-secondary" type="button" data-lss-item-remove="${escapeHtml(instance.instance_id)}">Удалить</button>
          </div>
        </div>
        ${renderCardDescription(source?.summary)}
        <div class="trader-meta" style="gap:6px; margin-top:8px;">
          ${source?.armor ? `<span class="meta-item">КД: ${escapeHtml(String(source.armor.armor_class_text || source.armor.armor_class || source.armor.ac_bonus || "см. описание"))}</span>` : ""}
          ${source?.weapon?.damage ? `<span class="meta-item">Урон: ${escapeHtml(String(source.weapon.damage.raw || source.weapon.damage.dice || "—"))}</span>` : ""}
          ${passiveCount ? `<span class="meta-item">Пассивы: ${passiveCount}</span>` : ""}
          ${actionCount ? `<span class="meta-item">Действия: ${actionCount}</span>` : ""}
          ${bonusCount ? `<span class="meta-item">Модификаторы: ${bonusCount}</span>` : ""}
          ${lssItemRequiresParserReview(source) ? `<span class="meta-item">${instance.automation_approved ? "Парсинг подтверждён" : "Автоматика заблокирована"}</span>` : ""}
        </div>
        ${instance.charges_max ? `<div style="display:flex; gap:7px; align-items:center; flex-wrap:wrap; margin-top:9px;"><span class="meta-item">Заряды ${instance.charges_current}/${instance.charges_max}</span><button class="btn btn-secondary" type="button" data-lss-item-charge="${escapeHtml(instance.instance_id)}" data-lss-item-charge-delta="-1">−</button><button class="btn btn-secondary" type="button" data-lss-item-charge="${escapeHtml(instance.instance_id)}" data-lss-item-charge-delta="1">＋</button>${source?.charges?.recharge ? `<span class="muted" style="font-size:12px;">${escapeHtml(source.charges.recharge)}</span>` : ""}</div>` : ""}
        ${instance.equipped && source?.attunement_required && !instance.attuned ? `<div class="muted" style="font-size:12px; margin-top:8px;">Эффекты отключены: требуется настройка.</div>` : ""}
        ${instance.equipped && lssItemRequiresParserReview(source) && !instance.automation_approved ? `<div class="muted" style="font-size:12px; margin-top:8px;">Карточка доступна, но КД, атаки, пассивы и действия не применяются до ручного подтверждения.</div>` : ""}
      </article>`;
  }
  const loose = inventory.filter(item => !item.equipped && !Object.hasOwn(gearIcons, item.slot));
  const groups = [true, false].map(equipped => {
    const items = inventory.filter(item => item.equipped === equipped && (equipped || Object.hasOwn(gearIcons, item.slot)));
    return items.length ? `<section class="lss-gear-group">
      <h4>${equipped ? "Экипировано" : "Доступно для экипировки"}</h4>
      <div class="lss-gear-items">${items.map(renderItem).join("")}</div>
    </section>` : "";
  }).join("");
  return groups + (loose.length ? `<details class="gear-loose"><summary>Без слота · ${loose.length}</summary>${loose.map(renderItem).join("")}</details>` : "");
}

function renderLssEquipmentSourceSummary(profile) {
  const compiled = profile?.__lssCompiled?.items || compileLssItemSources(profile);
  const ac = compiled.ac || {};
  const calculated = ac.calculated === null ? "—" : String(ac.calculated);
  return `<div class="cabinet-block" style="padding:12px;">
    <div class="flex-between" style="gap:10px; align-items:flex-start; flex-wrap:wrap;">
      <h4 style="margin:0;">Снаряжение</h4>
      <div class="trader-meta" style="gap:6px;">
        <span class="meta-item">Позиций ${compiled.inventory.length}</span>
        <span class="meta-item">Экипировано ${compiled.equipped_count}</span>
        <span class="meta-item">Настройка ${compiled.attuned_count}/3</span>
        ${compiled.review_blocked_count ? `<span class="meta-item">Нужна проверка · ${compiled.review_blocked_count}</span>` : ""}
      </div>
    </div>
    <div class="lss-gear-stats">
      <div class="stat-box lss-mini-box"><div class="muted">КД в листе</div><div style="font-size:18px;font-weight:900;">${escapeHtml(String(ac.sheet ?? "—"))}</div></div>
      <div class="stat-box lss-mini-box"><div class="muted">КД экипировки</div><div style="font-size:18px;font-weight:900;">${escapeHtml(calculated)}</div></div>
      <div class="stat-box lss-mini-box"><div class="muted">Оружие</div><div style="font-size:18px;font-weight:900;">${escapeHtml(String(compiled.weapons.length))}</div></div>
      <div class="stat-box lss-mini-box"><div class="muted">Действия</div><div style="font-size:18px;font-weight:900;">${escapeHtml(String(compiled.actions.length))}</div></div>
    </div>
    ${ac.calculated !== null && Number(ac.sheet) !== Number(ac.calculated) ? `<div class="lss-rich-block" style="padding:9px 11px; margin-top:10px; border-style:dashed;"><strong>КД отличается:</strong> лист ${escapeHtml(String(ac.sheet))}, экипировка ${escapeHtml(String(ac.calculated))}. <button class="btn btn-secondary" type="button" data-lss-item-apply-ac style="margin-left:8px;">Применить расчёт</button><div class="muted" style="font-size:12px; margin-top:5px;">Импортированный лист не переписывается автоматически, чтобы не задвоить «Доспех мага», щит или домашний эффект.</div></div>` : ""}
    ${compiled.warnings.length ? `<details style="margin-top:10px;"><summary style="cursor:pointer;">Предупреждения (${compiled.warnings.length})</summary><div style="display:grid; gap:6px; margin-top:8px;">${compiled.warnings.map((warning) => `<div class="meta-item" style="white-space:normal; justify-content:flex-start;">${escapeHtml(warning)}</div>`).join("")}</div></details>` : ""}
  </div>`;
}

function renderLssItemCatalog(profile) {
  const status = LSS_STATE.itemCatalogStatus;
  const categories = getLssItemCatalogCategories();
  const matches = searchLssItemCatalog();
  const sourceSummary = normalizeArray(LSS_STATE.itemCatalogSources || []).map((source) => `${source.label}: ${source.count || 0}`).join(" • ");
  return `<details class="cabinet-block" style="padding:12px;" ${LSS_STATE.itemCatalogQuery ? "open" : ""}>
    <summary style="cursor:pointer; display:flex; justify-content:space-between; align-items:center; gap:10px; list-style:none;"><strong>Добавить из каталога</strong><span class="meta-item">${escapeHtml(String(LSS_STATE.itemCatalog.length))} предметов</span></summary>
    <div class="muted" style="font-size:12px; margin-top:8px;">${escapeHtml(status === "loaded" ? sourceSummary : status === "loading" ? "Каталог загружается…" : "Каталог не найден по static-путям")}</div>
    <div class="lss-gear-search">
      <input id="lssItemCatalogSearch" class="input" type="search" autocomplete="off" placeholder="Меч, доспех, амулет…" value="${escapeHtml(LSS_STATE.itemCatalogQuery || "")}">
      <select id="lssItemCatalogCategory" class="input"><option value="all">Все категории</option>${categories.map(([name, count]) => `<option value="${escapeHtml(name)}" ${LSS_STATE.itemCatalogCategory === name ? "selected" : ""}>${escapeHtml(name)} (${count})</option>`).join("")}</select>
    </div>
    <div id="lssItemCatalogResults" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr)); gap:8px; margin-top:10px;">
      ${matches.map((item) => `<article class="lss-rich-block" style="padding:10px 12px;">
        <div class="flex-between" style="align-items:flex-start; gap:8px;"><strong style="overflow-wrap:anywhere;">${escapeHtml(item.name)}</strong><span class="meta-item">${escapeHtml(item.rarity_display)}</span></div>
        <div class="trader-meta" style="gap:5px; margin-top:6px;">${renderLssItemSourceBadges(item)}</div>
        ${renderCardDescription(item.summary)}
        <button class="btn btn-primary" type="button" data-lss-item-add="${escapeHtml(item.id)}" style="margin-top:9px;">＋ В лист персонажа</button>
      </article>`).join("") || `<div class="muted">Ничего не найдено.</div>`}
    </div>
  </details>`;
}

function renderEquipment(profile) {
  const equipment = sheetEntry(profile, "equipment");
  const inventory = getLssInventory(profile);
  return `
    <div class="lss-gear">
    ${renderLssEquipmentSourceSummary(profile)}
    <div class="lss-loadout">
      ${renderLoadout(profile,inventory)}
      <div class="cabinet-block lss-gear-results">
        <div class="flex-between"><h4 class="gear-selection"></h4>
          <button type="button" class="btn btn-secondary" data-gear-slot="">К надетым вещам</button>
        </div>
        <p class="lss-no-match" hidden></p>
        <div class="lss-gear-groups">${renderLssStructuredInventory(inventory)}</div>
      </div>
    </div>
    ${renderLssItemCatalog(profile)}
    <details class="cabinet-block" style="padding:12px;">
      <summary style="cursor:pointer; font-weight:800;">Записи о снаряжении</summary>
      <div class="lss-rich-block" style="margin-top:10px;">${renderRichText(equipment, "Снаряжение не заполнено.")}</div>
      <div class="muted" style="font-size:12px; margin-top:8px;">Записи не меняют КД, атаки и ресурсы.</div>
    </details>
    </div>
  `;
}

function bindSheetJournal(root) {
  const list = root.querySelector("details");
  if (!list) return;
  const search = list.querySelector("input");
  const buttons = [...list.querySelectorAll("[data-note-key]")];
  const pages = [...root.querySelectorAll("article")];
  const contents = pages.map(page => page.textContent.toLowerCase());
  const compact = () => root.clientWidth < 740;
  list.open = !compact();
  function select(index) {
    buttons.forEach((button, i) => {
      button.setAttribute("aria-pressed", String(i === index));
      pages[i].hidden = i !== index;
    });
    root.querySelector(".lss-note-empty").hidden = index >= 0;
  }
  buttons.forEach((button, i) => button.addEventListener("click", () => {
    select(i);
    if (compact()) {
      list.open = false;
      list.querySelector("summary").focus({preventScroll:true});
      list.scrollIntoView({block:"nearest"});
    }
  }));
  search.addEventListener("input", () => {
    const query = search.value.toLowerCase().trim();
    buttons.forEach((button, i) => {
      button.hidden = !contents[i].includes(query);
    });
    const first = buttons.findIndex(button => !button.hidden);
    select(first);
    list.querySelector("output").textContent = String(buttons.filter(button => !button.hidden).length);
  });
}

function renderNotes(profile) {
  const notes = journalKeys(profile).map(key => {
    const value = sheetEntry(profile, key);
    const text = entryPlainText(value).trim();
    const [first, ...rest] = text.split(/\r?\n/);
    const heading = !extractTipTapDoc(value) && rest.length && first.length <= 80;
    return {
      key, number: key.slice(6), first, text,
      title: heading ? first : "Заметка " + key.slice(6),
      body: heading ? rest.join("\n").trim() : value,
    };
  }).filter(note => note.text);
  const add = `<button class="btn btn-success" type="button" data-entry-edit="new-note">＋ Новая заметка</button>`;
  if (!notes.length) return `<div class="lss-journal"><section class="cabinet-block"><h4>Заметки персонажа</h4>${add}</section></div>`;
  return `<div class="lss-journal">
    <section class="cabinet-block lss-note-index">
      <details open>
        <summary>Заметки <output>${notes.length}</output></summary>
        <input type="search" class="input" placeholder="Поиск по записям" aria-label="Поиск по записям">
        ${notes.map((note,i) => `<button type="button" data-note-key="${note.key}" aria-pressed="${i===0}">
          <span>${note.number}</span><b>${escapeHtml(note.first)}</b></button>`).join("")}
      </details>
      ${add}
    </section>
    ${notes.map((note,i) => `<article class="cabinet-block" ${i ? "hidden" : ""}>
      <div class="lss-note-title">
        <h4>${escapeHtml(note.title)}</h4>
        <button type="button" class="btn btn-secondary" data-entry-edit="${note.key}" aria-label="Редактировать заметку ${note.number}">
          ${sheetIcon("M4 16 17 3l4 4L8 20l-5 1z M14 6l4 4")}</button>
      </div>
      <div class="lss-note-body">${renderRichText(note.body, "")}</div>
    </article>`).join("")}
    <p class="lss-note-empty" hidden>Ничего не найдено. Попробуйте другое слово.</p>
  </div>`;
}

function renderSpellcasting(profile) {
  const { ability, attack, saveDc, slots } = getSpellQuickSummary(profile);

  return `
    <div class="cabinet-block" style="padding:12px;">
      <h4 style="margin:0 0 10px;">Заклинания</h4>

      <div class="lss-casting-stats">
        <div class="stat-box" style="padding:10px; min-height:auto;"><div class="muted">База</div><div style="font-size:17px;font-weight:800; margin-top:6px;">${ruleLabel(ability, escapeHtml)}</div></div>
        <div class="stat-box" style="padding:10px; min-height:auto;"><div class="muted">Атака</div><div style="font-size:17px;font-weight:800; margin-top:6px;">${escapeHtml(formatSigned(attack))}</div></div>
        <div class="stat-box" style="padding:10px; min-height:auto;"><div class="muted">СЛ</div><div style="font-size:17px;font-weight:800; margin-top:6px;">${escapeHtml(String(saveDc))}</div></div>
      </div>

      <div style="margin-top:12px;">
        <div style="font-weight:800; margin-bottom:8px;">${ruleText("Осталось ячеек заклинаний", escapeHtml)}</div>
        ${
          slots.length
            ? `
              <div style="display:grid; margin-top:0; grid-template-columns:repeat(auto-fit,minmax(min(100%,112px),1fr)); gap:8px;">
                ${slots
                  .map(
                    (slot) => `
                      <div class="stat-box lss-mini-box" style="padding:9px 10px; min-height:auto;">
                        <div class="muted">${escapeHtml(String(slot.level))}-й круг</div>
                        ${renderSlotCount(slot)}
                      </div>
                    `
                  )
                  .join("")}
              </div>
            `
            : `<p style="margin-top:8px;">Ячейки пока не заполнены.</p>`
        }
      </div>
    </div>
  `;
}


function getSpellCatalogClassNeedles(profile) {
  return [
    unwrapValue(profile?.info?.charClass, ""),
    unwrapValue(profile?.info?.charSubclass, ""),
  ].map(normalizeLssSpellLookup).filter(Boolean);
}

function getSpellCatalogSuggestions(profile, query = "", limit = null) {
  const indexes = getLssSpellCatalogIndexes();
  const lookup = normalizeLssSpellLookup(query);
  const classNeedles = getSpellCatalogClassNeedles(profile);
  const level = Math.max(1, toNumber(unwrapValue(profile?.info?.level, 1), 1));
  const maxLevel = Math.max(0, Math.min(9, Math.ceil(level / 2)));
  const prepared = new Set(getPreparedSpellIds(profile).map(String));
  const book = new Set(getBookSpellIds(profile).map(String));
  return indexes.entries
    .map((spell) => {
      const name = safeText(spell.ru_name || spell.name || spell.title || spell.en_name, "");
      const haystack = normalizeLssSpellLookup([name, spell.en_name, spell.school, ...(spell.classes || [])].join(" "));
      const classes = normalizeArray(spell.classes).map(normalizeLssSpellLookup);
      const classMatch = classNeedles.some((needle) => classes.some((cls) => cls.includes(needle) || needle.includes(cls)));
      const spellLevel = normalizeSpellLevelValue(spell.level) ?? 0;
      const score = (classMatch ? 30 : 0) + (spellLevel <= maxLevel ? 10 : 0) + (prepared.has(String(spell.id)) ? 4 : 0) + (book.has(String(spell.id)) ? 3 : 0);
      return { spell, name, haystack, classMatch, spellLevel, score };
    })
    .filter((item) => item.name && (!lookup || item.haystack.includes(lookup)))
    .sort((a, b) => {
      if (lookup) {
        const aExact = normalizeLssSpellLookup(a.name) === lookup ? 1 : 0;
        const bExact = normalizeLssSpellLookup(b.name) === lookup ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
      }
      if (a.score !== b.score) return b.score - a.score;
      if (a.spellLevel !== b.spellLevel) return a.spellLevel - b.spellLevel;
      return a.name.localeCompare(b.name, "ru");
    })
    .slice(0, limit || LSS_STATE.spellCatalogLimit || 36);
}

function isSpellAlreadyInProfile(profile, spell) {
  const ids = new Set([...getBookSpellIds(profile), ...getPreparedSpellIds(profile)].map(String));
  if (ids.has(String(spell.id))) return true;
  const lookup = normalizeLssSpellLookup(spell.ru_name || spell.name || spell.en_name);
  return getSpellCardsExpanded(profile).some((card) => normalizeLssSpellLookup(card.name || card.ru_name || card.title) === lookup);
}

function renderParsedSpellCatalogResults(profile, query = LSS_STATE.spellCatalogQuery) {
  const suggestions = getSpellCatalogSuggestions(profile, query);
  if (!suggestions.length) return `<div class="muted" style="padding:10px 2px;">По запросу ничего не найдено.</div>`;
  return suggestions.map(({ spell, name, spellLevel }) => {
    const exists = isSpellAlreadyInProfile(profile, spell);
    const classes = normalizeArray(spell.classes).slice(0, 4).join(", ");
    return `
      <div class="lss-rich-block lss-spell-result">
        <div style="min-width:0;">
          <div style="font-weight:900; overflow-wrap:anywhere;">${escapeHtml(name)}</div>
          <div class="muted" style="font-size:12px; margin-top:3px;">${spellLevel === 0 ? "заговор" : `${escapeHtml(String(spellLevel))} круг`}${spell.school ? ` • ${escapeHtml(String(spell.school))}` : ""}${classes ? ` • ${escapeHtml(classes)}` : ""}</div>
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
          ${exists ? `<span class="meta-item">уже добавлено</span>` : `
            <button class="btn btn-secondary" type="button" data-lss-spell-add="${escapeHtml(String(spell.id))}" data-lss-spell-prepared="0">В книгу</button>
            <button class="btn btn-primary" type="button" data-lss-spell-add="${escapeHtml(String(spell.id))}" data-lss-spell-prepared="1">＋ Подготовить</button>
          `}
        </div>
      </div>`;
  }).join("");
}

function renderParsedSpellCatalog(profile) {
  const indexes = getLssSpellCatalogIndexes();
  const statusLabel = LSS_STATE.parsedSpellCatalogStatus === "loaded"
    ? `всего ${indexes.entries.length}`
    : LSS_STATE.parsedSpellCatalogStatus === "rules-fallback"
      ? `базовый набор · ${indexes.entries.length}`
      : LSS_STATE.parsedSpellCatalogStatus === "loading" ? "каталог загружается…" : "каталог не найден";
  return `
    <details class="cabinet-block" id="lssParsedSpellCatalogPanel" ${getSection("lssParsedSpellCatalogPanel")?.open ? "open" : ""} style="padding:12px; margin-top:12px;">
      <summary style="cursor:pointer; font-weight:900; color:var(--gold,#d6b36a);">Каталог заклинаний <span class="muted" style="font-weight:600;">• ${escapeHtml(statusLabel)}</span></summary>
      <div style="margin-top:10px;">
        <input id="lssSpellCatalogSearch" class="input" type="search" autocomplete="off" placeholder="Название, школа, класс…" value="${escapeHtml(LSS_STATE.spellCatalogQuery || "")}" style="width:100%; margin-bottom:10px;">
        <div id="lssSpellCatalogResults" style="display:grid; gap:8px; max-height:520px; overflow:auto; padding-right:4px;">
          ${renderParsedSpellCatalogResults(profile)}
        </div>
      </div>
    </details>`;
}

function findProfileSpellCard(profile, id) {
  const raw = String(id || "");
  return getSpellCardsExpanded(profile).find((card) => [card.id, card.catalog_id, card.external_id, card._id].map(String).includes(raw)) || null;
}

function appendCatalogSpell(profile,spell,prepared,sourceKind="parsed-spell-catalog") {
  const card = normalizeCatalogSpellForLss(spell, { prepared, sourceKind, confidence: "catalog-selected" });
  profile.spellsMeta = profile.spellsMeta && typeof profile.spellsMeta === "object" ? profile.spellsMeta : {};
  const cards = getSpellCardsExpanded(profile).map((item) => ({ ...item }));
  const lookup = normalizeLssSpellLookup(card.name);
  const existingIndex = cards.findIndex((item) => String(item.catalog_id || item.id || "") === String(card.catalog_id || card.id) || normalizeLssSpellLookup(item.name || item.ru_name) === lookup);
  if (existingIndex >= 0) cards[existingIndex] = { ...cards[existingIndex], ...card, prepared: Boolean(prepared || cards[existingIndex].prepared) };
  else cards.push(card);
  const book = Array.from(new Set([...(profile.spellsMeta.book || []).map(String), String(card.catalog_id || card.id)]));
  const preparedIds = Array.from(new Set([...(profile.spellsMeta.prepared || []).map(String), ...(prepared ? [String(card.catalog_id || card.id)] : [])]));
  profile.spellsMeta = { ...profile.spellsMeta, cards, bookExpanded: cards, preparedExpanded: cards.filter((item) => item.prepared || preparedIds.includes(String(item.catalog_id || item.id))), book, prepared: preparedIds };
  profile.spellCards = cards;
  profile.spellsExpanded = cards;
}

function addCatalogSpellToProfile(spellId, prepared = false) {
  const indexes = getLssSpellCatalogIndexes();
  const spell = indexes.byId.get(String(spellId)) || indexes.entries.find((entry) => String(entry.id) === String(spellId));
  if (!spell || !LSS_STATE.profile) return false;
  const profile = cloneData(LSS_STATE.profile);
  appendCatalogSpell(profile,spell,prepared);
  setLssData(profile, { persistLocal: true, source: "manual" });
  return true;
}

function toggleProfileSpellPrepared(spellId) {
  if (!LSS_STATE.profile) return;
  const profile = cloneData(LSS_STATE.profile);
  const card = findProfileSpellCard(profile, spellId);
  if (!card) return;
  profile.spellsMeta = profile.spellsMeta && typeof profile.spellsMeta === "object" ? profile.spellsMeta : {};
  const canonicalId = String(card.catalog_id || card.id || card.external_id || spellId);
  const prepared = new Set(getPreparedSpellIds(profile).map(String));
  const aliases = [canonicalId, card.id, card.external_id].filter(Boolean).map(String);
  const isPrepared = Boolean(card.prepared) || aliases.some(id => prepared.has(id));
  // Keep the original export's existing lists in sync when it uses external IDs.
  for (const root of [profile.spells, profile.__lssRoot?.spells, profile.externalSpells]) {
    if (!Array.isArray(root?.prepared)) continue;
    root.prepared = root.prepared.filter(id => !aliases.includes(String(id)));
    if (!isPrepared) root.prepared.push(card.external_id || canonicalId);
  }
  if (isPrepared) aliases.forEach(id => prepared.delete(id));
  else prepared.add(String(card.external_id || canonicalId));
  if (Array.isArray(profile.preparedSpellIds)) profile.preparedSpellIds = [...prepared];
  const cards = getSpellCardsExpanded(profile).map((item) => {
    const itemId = String(item.catalog_id || item.id || item.external_id || "");
    return itemId === canonicalId ? { ...item, prepared: !isPrepared } : item;
  });
  profile.spellsMeta = { ...profile.spellsMeta, prepared: Array.from(prepared), cards, preparedExpanded: cards.filter((item) => item.prepared || prepared.has(String(item.catalog_id || item.id || item.external_id || ""))), bookExpanded: cards };
  profile.spellCards = cards;
  profile.spellsExpanded = cards;
  setLssData(profile, { persistLocal: true, source: "manual" });
}

function removeProfileSpell(spellId) {
  if (!LSS_STATE.profile) return;
  const profile = cloneData(LSS_STATE.profile);
  const card = findProfileSpellCard(profile, spellId);
  if (!card) return;
  const canonicalIds = new Set([card.id, card.catalog_id, card.external_id, spellId].filter(Boolean).map(String));
  const cards = getSpellCardsExpanded(profile).filter((item) => ![item.id, item.catalog_id, item.external_id].filter(Boolean).map(String).some((id) => canonicalIds.has(id)));
  profile.spellsMeta = profile.spellsMeta && typeof profile.spellsMeta === "object" ? profile.spellsMeta : {};
  profile.spellsMeta = {
    ...profile.spellsMeta,
    cards,
    book: (profile.spellsMeta.book || []).map(String).filter((id) => !canonicalIds.has(id)),
    prepared: (profile.spellsMeta.prepared || []).map(String).filter((id) => !canonicalIds.has(id)),
    preparedExpanded: cards.filter((item) => item.prepared),
    bookExpanded: cards,
  };
  profile.spellCards = cards;
  profile.spellsExpanded = cards;
  setLssData(profile, { persistLocal: true, source: "manual" });
}

function renderSpellCards(profile) {
  // Imported annotations may exist only on the original card.
  const importedNotes = new Map();
  for (const original of normalizeArray(profile?.__lssRoot?.spellCards)) {
    if (original?.id && typeof original.notes === "string") {
      importedNotes.set(String(original.id), original.notes);
    }
  }
  const expanded = getSpellCardsExpanded(profile).map((card, index) => ({
    ...normalizeSpellCard(card, index),
    concentration: card?.concentration === true,
    notes: card?.notes ?? importedNotes.get(String(card?.catalog_id || card?.id)) ?? card?.meta ?? "",
  }));
  const prepared = getPreparedSpellIds(profile).map(String);
  const unresolvedCount = profile?.spellsMeta?.externalBridge?.unresolved_ids?.length || 0;
  const previous = getSection("lssBookFilters")?.elements;
  const levels = [...new Set(expanded.map(card => String(card.level ?? "")))]
    .filter(level => /^[0-9]$/.test(level)).sort();
  const cardsBlock = expanded.length ? `
    <form id="lssBookFilters" aria-label="Фильтры книги">
      <select class="input" name="circle" aria-label="Круг заклинания">
        <option value="">Все круги</option>
        ${levels.map(level => `<option value="${level}" ${previous?.circle.value === level ? "selected" : ""}>${level === "0" ? "Заговоры" : level + "-й круг"}</option>`).join("")}
      </select>
      <label><input type="checkbox" name="prepared" ${previous?.prepared.checked ? "checked" : ""}> Подготовленные</label>
      <label><input type="checkbox" name="focusOnly" ${previous?.focusOnly.checked ? "checked" : ""}> Концентрация</label>
      <button class="btn btn-secondary" type="reset">Сбросить</button>
    </form>
    <p id="lssNoMatches" hidden>В книге нет заклинаний с такими параметрами.</p>
    <div class="lss-spell-grid" id="lssBookCards">
      ${expanded.map((spell) => {
        const canonicalId = String(spell.catalogId || spell.id || spell.externalId);
        const isPrepared = spell.prepared || [canonicalId, spell.id, spell.externalId].some(id => id && prepared.includes(String(id)));
        return `
          <div class="lss-rich-block lss-spell-card" data-level="${escapeHtml(String(spell.level))}"
               data-prepared="${isPrepared ? "1" : ""}" data-focus="${spell.concentration || /концентрац|concentration/i.test(spell.duration) ? "1" : ""}">
            <div class="flex-between" style="align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
              <h4 style="margin:0; overflow-wrap:anywhere;">${escapeHtml(String(spell.name))}</h4>
              ${isPrepared ? `<span class="quality-badge" style="padding:2px 7px; min-height:auto;">подготовлено</span>` : `<span class="meta-item" style="padding:2px 7px; min-height:auto;">в книге</span>`}
            </div>
            <div class="inv-item-details" style="margin-bottom:8px; gap:6px;">
              ${spell.level !== "" ? `<span>${Number(spell.level) === 0 ? "Заговор" : `Круг: ${escapeHtml(String(spell.level))}`}</span>` : ""}
              ${spell.school ? `<span>${escapeHtml(String(spell.school))}</span>` : ""}
              ${spell.time ? `<span>${ruleText(String(spell.time), escapeHtml)}</span>` : ""}
              ${spell.range ? `<span>${escapeHtml(String(spell.range))}</span>` : ""}
              ${spell.concentration && !/концентрац|concentration/i.test(spell.duration) ? `<span class="lss-focus-tag">${ruleText("Концентрация", escapeHtml)}</span>` : ""}
              ${spell.duration ? `<span>${ruleText(String(spell.duration), escapeHtml)}</span>` : ""}
            </div>
            ${spell.components ? `<div class="muted" style="margin-bottom:8px; font-size:12px;">${escapeHtml(String(spell.components))}</div>` : ""}
            ${spell.description ? renderCardDescription(spell.description, "Описание заклинания") : `<div class="muted">Нет описания.</div>`}
            ${spell.notes ? `<div class="muted" style="margin-top:8px; font-size:14px;">${escapeHtml(String(spell.notes))}</div>` : ""}
            <div style="display:flex; gap:7px; flex-wrap:wrap; margin-top:10px;">
              <button class="btn btn-secondary" type="button" data-lss-spell-toggle-prepared="${escapeHtml(canonicalId)}">${isPrepared ? "Снять подготовку" : "Подготовить"}</button>
              <button class="btn btn-secondary" type="button" data-lss-spell-remove="${escapeHtml(canonicalId)}">Удалить</button>
            </div>
          </div>`;
      }).join("")}
    </div>` : `<div class="muted">Книга пока пуста. Откройте каталог ниже, чтобы добавить заклинание.</div>`;

  return `
    <div class="cabinet-block" style="padding:12px;">
      <h4 style="margin:0 0 10px;">${sheetIcon(LSS_TAB_DEFS.find(tab => tab.key === "spells").icon)} Книга заклинаний · ${expanded.length}</h4>
      ${unresolvedCount ? `<p class="muted">Не удалось определить заклинания при импорте (${unresolvedCount}). Записи сохранены.</p>` : ""}
      ${cardsBlock}
    </div>
    ${renderParsedSpellCatalog(profile)}
  `;
}

// ------------------------------------------------------------
// 🧱 MAIN LSS RENDER
// ------------------------------------------------------------
export function renderLSS() {
  const container = getSection("cabinet-lss");
  if (!container) return;

  const profile = LSS_STATE.profile;

  const expanded = Boolean(container.querySelector(".lss-compact-header[open]"));
  const tabOffset = container.querySelector(".lss-ref-tabs")?.scrollLeft || 0;
  const previousSlot = container.querySelector(".gear-slot[aria-pressed=true]")?.dataset.gearSlot || "";
  container.innerHTML = `
    ${renderTopToolbar()}
    ${profile ? renderDiceDock() : ""}
    ${renderImportPanel()}
    ${profile ? renderEditPanel(profile) : ""}
    ${
      profile
        ? `
          <div class="lss-root lss-ref-root" ${LSS_STATE.editPanelOpen ? "hidden" : ""}>
            <div id="lssTabsSection">${renderLssTabs()}</div>
            ${renderSheetHeader(profile, expanded)}
            <div id="lssActivePanel" class="lss-ref-active-panel">${renderActiveLssTab(profile)}</div>
          </div>
        `
        : renderEmptyState()
    }
  `;

  const tabs = container.querySelector(".lss-ref-tabs");
  if (tabs && tabs.scrollWidth > tabs.clientWidth) {
    tabs.scrollLeft = tabOffset;
    const box = tabs.querySelector('[aria-current="page"]')?.getBoundingClientRect();
    const rail = tabs.getBoundingClientRect();
    if (box && box.left < rail.left) tabs.scrollLeft += box.left - rail.left - 4;
    else if (box && box.right > rail.right) tabs.scrollLeft += box.right - rail.right + 4;
  }
  bindLssActions(previousSlot);
  bindClassPicker("quick");
  bindCreationStats();
  bindStart();
  const languageRoot=getSection("lssLanguages");
  if(languageRoot && !languageRoot.dataset.bound) {
    languageRoot.dataset.bound="1";
    for(const id of ["Class","Race","Subrace","Background"]) getSection("lssQuickCreate"+id).addEventListener("change",refreshLanguages);
    refreshLanguages();
    ensureLssItemCatalogLoaded().then(()=>{if(languageRoot.isConnected) creationLoadout()});
  }
  if (LSS_STATE.editPanelOpen) bindClassPicker("edit");
}

// ------------------------------------------------------------
// 📜 HISTORY STUB
// ------------------------------------------------------------
export function renderHistory() {
  const container = getSection("cabinet-history");
  if (!container) return;

  container.innerHTML = `
    <div class="cabinet-block">
      <h3>📜 История</h3>
      <p>
        История сайта и транзакций больше не рендерится из LSS-модуля.
        Этот раздел оставлен совместимым только временно, пока не вынесем
        отдельный <code>history.js</code>.
      </p>
    </div>
  `;
}

// ------------------------------------------------------------
// 🔧 OPTIONAL BRIDGE HELPERS
// ------------------------------------------------------------
export function getLssProfile() {
  return LSS_STATE.profile;
}

export function getLssRaw() {
  return LSS_STATE.raw;
}

export function getLssCompiledProfile() {
  return cloneData(LSS_STATE.profile?.__lssCompiled || null);
}

export function getLssImportAudit() {
  return cloneData(LSS_STATE.profile?.__lssImportAudit || null);
}

export function setLssData(raw, options = {}) {
  const {
    persistLocal = true,
    source = "manual",
  } = options || {};

  const inputRaw = cloneData(raw);
  const normalizedProfile = mergeOriginalLssSpellMeta(normalizeProfile(inputRaw) || inputRaw, inputRaw);
  const normalizedRaw = normalizeLssProfileForSave(normalizedProfile);
  LSS_STATE.raw = cloneData(normalizedRaw);
  LSS_STATE.profile = hydrateLssCompiledProfile(hydrateOriginalLssSpellExport(mergeOriginalLssSpellMeta(normalizeProfile(cloneData(normalizedRaw)), inputRaw)), inputRaw);
  LSS_STATE.source = source;
  broadcastLssProfile(LSS_STATE.profile);
  if (!LSS_TAB_DEFS.some((tab) => tab.key === LSS_STATE.activeTab)) {
    LSS_STATE.activeTab = "overview";
  }

  if (persistLocal) {
    saveLocalLssRaw(LSS_STATE.raw);
  }

  // setLssData remains synchronous for compatibility. The richer parsed catalog
  // hydrates in a second safe pass when it was not loaded yet.
  if (LSS_STATE.parsedSpellCatalogStatus === "idle" || LSS_STATE.parsedSpellCatalogStatus === "loading") {
    ensureLssParsedSpellCatalogLoaded().then(() => {
      if (!LSS_STATE.profile) return;
      LSS_STATE.profile = hydrateLssCompiledProfile(hydrateOriginalLssSpellExport(LSS_STATE.profile), LSS_STATE.raw);
      LSS_STATE.raw = normalizeLssProfileForSave(LSS_STATE.profile);
      if (persistLocal) saveLocalLssRaw(LSS_STATE.raw);
      broadcastLssProfile(LSS_STATE.profile);
      if (LSS_STATE.activeTab === "spells") renderLSS();
    }).catch(() => {});
  }
  if (LSS_STATE.itemCatalogStatus === "idle" || LSS_STATE.itemCatalogStatus === "loading") {
    ensureLssItemCatalogLoaded().then(() => {
      if (!LSS_STATE.profile) return;
      LSS_STATE.profile = hydrateLssCompiledProfile(LSS_STATE.profile, LSS_STATE.raw);
      LSS_STATE.raw = normalizeLssProfileForSave(LSS_STATE.profile);
      if (persistLocal) saveLocalLssRaw(LSS_STATE.raw);
      broadcastLssProfile(LSS_STATE.profile);
      if (LSS_STATE.activeTab === "equipment" || LSS_STATE.activeTab === "overview") renderLSS();
    }).catch(() => {});
  }
}

export function clearLssData(options = {}) {
  const { persistLocal = true } = options || {};

  LSS_STATE.raw = null;
  LSS_STATE.profile = null;
  LSS_STATE.source = "empty";
  LSS_STATE.activeTab = "overview";

  if (persistLocal) {
    clearLocalLssRaw();
  }
}

export async function initLSS() {
  await ensureLssConstructorRulesLoaded();
  await ensureLssFeatRulesLoaded();
  await ensureLssItemCatalogLoaded();
  await loadLSS();
  renderLSS();
}

// ------------------------------------------------------------
// 🌉 LEGACY BRIDGE
// ------------------------------------------------------------
window.lssModule = {
  loadLSS,
  renderLSS,
  renderHistory,
  getLssProfile,
  getLssRaw,
  getLssCompiledProfile,
  getLssImportAudit,
  getLssRulesDataContractSnapshot,
  ensureLssItemCatalogLoaded,
  compileLssItemSources,
  setLssData,
  clearLssData,
  initLSS,
};
