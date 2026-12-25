import {bindObjects,objectForm,objectLayer,objectOptions,solidTiles} from "./modules/sceneObjects.js?v=2";
import {bindSceneAssets} from "./modules/sceneAssets.js?v=2";
import {viewportControls,bindSceneView,forgetScene} from "./modules/sceneViewport.js?v=3";
import { findRule, ruleLabel } from "./modules/ruleTerms.js";
import { SKILL_LABELS } from "./modules/ruleGlossary.js";
// Master Room: стол, участники, доступы, выдачи, журнал и интеграция боя.
// Боевой профиль собирается из LSS, экипировки и эффектов либо из Бестиария.
// Расход ресурсов одной серии действий атомарен; у каждого участника свой снимок и ресурсы.
// Модуль управляет инициативой, перезарядкой монстров и окнами действий логова.
// Cabinet подключает runtime; локальные и общие сценарии следует проверять отдельно.

import {
  apiGet,
  apiWrite,
  buildUserScopedStorageKey,
  escapeHtml,
  formatDateTime,
  formatTime,
  getCurrentRole,
  getCurrentUser,
  getHeaders,
  getSection,
  getToken,
  normalizeRole,
  safeArray,
  safeNumber,
  safeText,
  showToast,
  trimText,
  tryParseJson,
} from "./shared.js";

import {
  getLssProfile,
  getLssRaw,
  getLssCompiledProfile,
  getLssImportAudit,
} from "./longstoryshort.js";

import {
  bindCombatModule,
  findOpportunityAttack,
  renderCombatModule,
  rollOpportunityAttack, turnIcon,
} from "./combat.js?v=room-42";

import {
  buildCombatVisionPolygon,
  buildCombatVisionSnapshot,
  normalizeSceneRulesScene,
} from "./modules/combat-scene-rules.js";

import {
  getCodexState,
} from "./bestiari.js";

const MASTER_ROOM_VERSION = "master-room-v26-monster-turn-resets-lair";
const MASTER_ROOM_API_SYNC_ENABLED = false;
const MASTER_ROOM_LOBBY_ID = "__master_room_lobby__";
const MASTER_ROOM_BESTIARY_RESULT_LIMIT = 60;
const MASTER_ROOM_BESTIARY_CARD_LIMIT = 18;
let masterRoomBestiarySearchTimer = null;
let masterRoomJournalSearchTimer = null;
let masterRoomLssBridgeTimer = null;
let masterRoomLssBridgeBound = false;

// Round 47: Master Room больше не ждёт, пока модуль Бестиария сам откроют и прогреют.
// Для пула монстров у нас отдельный bridge: читаем тяжёлый seed напрямую и держим его только в памяти.
// В localStorage НЕ пишем весь файл, иначе можно убить квоту браузера.
const MASTER_ROOM_BESTIARY_BRIDGE_URLS = [
  "/static/data/bestiary_bestiari_preview.json",
  "/static/data/bestiary_normalized_round1.json",
  "/static/bestiary_bestiari_preview.json",
  "/data/bestiary_bestiari_preview.json",
];

// Round 37 design note:
// Master Room постепенно становится боевым/GM-узлом, где:
// - персонаж = LSS sheet + inventory/equipment + buffs/effects;
// - противник = Bestiary statblock + encounter overrides + items/buffs/effects.
// Этот файл пока НЕ считает всю механику предметов/бафов, а прокладывает навигацию
// и контекстные панели, чтобы позже подключить общий source-grants/equipment engine.
const STORAGE_PREFIX = "dnd_trader_master_room_runtime_";
const UI_STORAGE_KEY = "dnd_trader_master_room_ui";

const MASTER_TABS = [
  { key: "table", label: "Обзор", icon: "♛", hint: "лобби и сцена" },
  { key: "party", label: "Партия", icon: "⚜", hint: "игроки и LSS" },
  { key: "access", label: "Доступы", icon: "▣", hint: "видимость" },
  { key: "traders", label: "Торговцы", icon: "◍", hint: "сцены и скидки" },
  { key: "grants", label: "Выдача", icon: "✦", hint: "предметы и золото" },
  { key: "combat", label: "Бой", icon: "⚔", hint: "инициатива" },
  { key: "journal", label: "Журнал", icon: "☷", hint: "события" },
  { key: "notes", label: "Заметки", icon: "✎", hint: "игрок/GM" },
];

const DEFAULT_VISIBILITY = {
  sheet: "party",
  inventory: "hidden",
  stats: "party",
  biography: "hidden",
  notes: "hidden",
  combat: "party",
};

const MASTER_ROOM_STATE = {
  loaded: false,
  source: "empty",
  role: "player",
  tables: [],
  activeTableId: null,
  activeTab: "table",
  joinToken: "",
  searchQuery: "",
  ui: {
    createOpen: false,
    quickActionsOpen: false,
    diceDrawerOpen: false,
    selectedMemberId: "",
    selectedEventId: "",
    actionType: "attack",
    combatLogFilter: "all",
    combatHideSecondary: false,
    journalFilter: "all",
    journalQuery: "",
    journalActor: "all",
    journalVisibleCount: 36,
    // Round 40: выбранный монстр Бестиария для краткой сводки перед добавлением в бой.
    selectedBestiaryMonsterId: "",
    selectedCombatEntryId: "",
    selectedCombatTargetId: "",
    bestiaryMonsterSearch: "",
    bestiaryBridgeEntries: [],
    bestiaryBridgeLoaded: false,
    bestiaryBridgeLoading: false,
    bestiaryBridgeError: "",
    bestiaryBridgeSource: "",
    combatSetupOpen: false,
    gameBoardOpen: false,
    // Редактор игрового поля: один активный инструмент и черновая первая точка.
    gameBoardTool: "select",
    gameBoardDraft: null,
    // Режим обзора игрового поля: GM видит всю сцену, token — глазами выбранного токена.
    gameBoardVisionMode: "gm",
    gameBoardVisionObserverId: "",
    selectedSceneObjectId: "",
    selectedSceneObjectType: "",
    selectedNoteId: "",
  },
};

function isGmRole() {
  return normalizeRole(getCurrentRole()) === "gm";
}

function getUserKey() {
  const user = getCurrentUser();
  return String(user?.id || user?.email || user?.nickname || "guest");
}

function makeId(prefix = "mr") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function makeToken(length = 8) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function displayText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return value.trim() || fallback;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const joined = value.map((item) => displayText(item, "")).filter(Boolean).join(", ");
    return joined || fallback;
  }
  if (typeof value === "object") {
    const direct = value.name || value.title || value.label || value.value || value.text || value.ru || value.en;
    if (direct && direct !== value) return displayText(direct, fallback);
    try {
      const compact = JSON.stringify(value);
      return compact && compact !== "{}" ? compact.slice(0, 160) : fallback;
    } catch (_) {
      return fallback;
    }
  }
  return safeText(value, fallback);
}

function clampText(value, maxLength = 120) {
  const text = displayText(value, "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength).trim()}...` : text;
}

function displayName(value, fallback = "Без названия") {
  return clampText(displayText(value, fallback), 80) || fallback;
}

function readUiState() {
  try {
    const parsed = tryParseJson(localStorage.getItem(UI_STORAGE_KEY));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeUiState() {
  try {
    localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({
      activeTab: MASTER_ROOM_STATE.activeTab,
      activeTableId: MASTER_ROOM_STATE.activeTableId,
      quickActionsOpen: MASTER_ROOM_STATE.ui.quickActionsOpen,
      diceDrawerOpen: MASTER_ROOM_STATE.ui.diceDrawerOpen,
      combatLogFilter: MASTER_ROOM_STATE.ui.combatLogFilter,
      combatHideSecondary: MASTER_ROOM_STATE.ui.combatHideSecondary,
      journalFilter: MASTER_ROOM_STATE.ui.journalFilter,
      journalActor: MASTER_ROOM_STATE.ui.journalActor,
      combatSetupOpen: MASTER_ROOM_STATE.ui.combatSetupOpen,
      gameBoardOpen: MASTER_ROOM_STATE.ui.gameBoardOpen,
      gameBoardVisionMode: MASTER_ROOM_STATE.ui.gameBoardVisionMode,
      gameBoardVisionObserverId: MASTER_ROOM_STATE.ui.gameBoardVisionObserverId,
    }));
  } catch (_) {}
}

function getStorageKey() {
  return buildUserScopedStorageKey(STORAGE_PREFIX);
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(getStorageKey());
    return raw ? tryParseJson(raw) : null;
  } catch (_) {
    return null;
  }
}

// Снимок локального стола хранится в пользовательском ключе браузера.
function saveLocal() {
  try {
    localStorage.setItem(getStorageKey(), JSON.stringify({ tables: MASTER_ROOM_STATE.tables.filter((table) => !table.sharedCombatId) }));
    return true;
  } catch (_) { return false; }
}

// Старый локальный контур: запись в localStorage; общий бой использует отдельные серверные маршруты.
async function persistMasterRoom() {
  saveLocal();
  writeUiState();

  // Сейчас у backend нет bulk-save endpoint для всего runtime-состояния Master Room.
  // Старый вариант пробовал POST/PUT/PATCH в несколько несуществующих/несовместимых URL,
  // из-за чего консоль забивалась 404/405/422. Пока держим Master Room local-first.
  if (!MASTER_ROOM_API_SYNC_ENABLED) {
    MASTER_ROOM_STATE.source = "local";
    return true;
  }

  const payload = { tables: MASTER_ROOM_STATE.tables };
  const result = await apiWrite("/gm/master-room", payload, ["PATCH"]);

  MASTER_ROOM_STATE.source = result ? "api" : "local";
  return true;
}

function emitMasterEvent(event = {}) {
  const table = getActiveTable();
  const detail = {
    id: event.id || makeId("event"),
    scope: event.scope || "gm",
    type: event.type || "system",
    title: displayText(event.title, "Событие стола"),
    description: displayText(event.description, ""),
    actor: displayText(event.actor || getCurrentUser()?.nickname || getCurrentUser()?.email, "system"),
    table_id: table?.id || "",
    table_title: table?.title || "",
    created_at: event.created_at || new Date().toISOString(),
    ...event,
  };

  if (table) {
    table.events = [detail, ...safeArray(table.events)].slice(0, 80);
    if (detail.type === "combat" || detail.type === "roll" || detail.type === "damage" || detail.type === "heal") {
      table.combat = normalizeCombat(table.combat, table);
      table.combat.log = [combatLogFromEvent(detail), ...safeArray(table.combat.log)].slice(0, 120);
    }
  }

  try {
    window.dispatchEvent(new CustomEvent("dnd:history:add", { detail }));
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

function combatLogFromEvent(event = {}) {
  return {
    id: event.id || makeId("log"),
    event_type: event.combat_type || event.type || "note",
    actor_name: displayText(event.actor, "system"),
    target_name: displayText(event.target_name, ""),
    reason: displayText(event.title, "Событие"),
    summary: displayText(event.description || event.title, ""),
    total: event.total ?? null,
    dice: event.dice || "",
    scope: event.scope || "public",
    created_at: event.created_at || new Date().toISOString(),
  };
}


function normalizeNotes(list = []) {
  const current = getCurrentUser();
  const fallbackAuthor = displayText(current?.nickname || current?.email, "Игрок");
  const source = Array.isArray(list)
    ? list
    : displayText(list, "")
      ? [{ text: displayText(list, ""), title: "Заметка стола", scope: "gm" }]
      : [];
  return safeArray(source).map((raw, index) => ({
    id: String(raw.id || raw.note_id || makeId(`note_${index}`)),
    title: safeText(raw.title || raw.name, index ? `Заметка ${index + 1}` : "Заметка"),
    text: safeText(raw.text || raw.body || raw.content || raw.description, ""),
    scope: safeText(raw.scope || raw.visibility || raw.mode, "gm"),
    author_id: String(raw.author_id || raw.user_id || current?.id || current?.email || ""),
    author: safeText(raw.author || raw.author_name || fallbackAuthor, fallbackAuthor),
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || raw.created_at || new Date().toISOString(),
  })).filter((note) => note.title || note.text);
}

// Адаптер загружаемых снимков стола: поля, участники, журнал, торговцы и состояние боя.
function normalizeTable(raw = {}, index = 0) {
  const currentUser = getCurrentUser();
  const ownerId = String(raw.owner_user_id || raw.owner_id || raw.created_by || currentUser?.id || currentUser?.email || "owner");
  const id = String(raw.id || raw.table_id || makeId(`table_${index}`));
  const table = {
    id,
    title: safeText(raw.title || raw.name, index ? `Стол ${index + 1}` : "Новый стол"),
    token: safeText(raw.token || raw.join_code || makeToken(), ""),
    campaign: safeText(raw.campaign || raw.campaign_name, "Кампания"),
    scene: safeText(raw.scene || raw.active_scene, "Сцена не выбрана"),
    scene_description: safeText(raw.scene_description || raw.description, ""),
    // Round 42: контракт сцены/карты. Это ещё не полноценный VTT, но уже
    // место, где хранятся размеры карты, сетка, свет, видимость и базовая логика movement.
    scene_state: normalizeMasterScene(raw.scene_state || raw.scene_map || raw.map || {}, raw),
    status: safeText(raw.status, "active"),
    owner_user_id: ownerId,
    owner_label: safeText(raw.owner_label || raw.owner_name || currentUser?.nickname || currentUser?.email, "GM"),
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || new Date().toISOString(),
    members: normalizeMembers(raw.members || raw.players || raw.party || []),
    traders: normalizeTraders(raw.traders || raw.shared_traders || []),
    grants: normalizeGrants(raw.grants || raw.rewards || []),
    access: normalizeAccess(raw.access || raw.visibility || {}),
    events: safeArray(raw.events || raw.journal || raw.log).map(normalizeEvent),
    combat: null,
    notes: normalizeNotes(raw.notes || raw.gm_notes || raw.player_notes || []),
  };
  table.combat = normalizeCombat(raw.combat, table);
  return table;
}

function normalizeMembers(list = []) {
  return safeArray(list).map((raw, index) => {
    const profile = raw.profile || raw.character || {};
    const name = displayText(
      raw.nickname || raw.display_name || raw.name || raw.email || profile.name || profile.info?.name,
      `Игрок ${index + 1}`
    );
    return {
      id: String(raw.id || raw.member_id || raw.user_id || makeId(`member_${index}`)),
      user_id: raw.user_id || raw.id || null,
      profile_binding_id: displayText(raw.profile_binding_id, ""),
      profile_character_id: displayText(raw.profile_character_id, ""),
      profile_fingerprint: displayText(raw.profile_fingerprint, ""),
      profile_revision: displayText(raw.profile_revision, ""),
      profile_updated_at: raw.profile_updated_at || "",
      profile_owner_user_id: displayText(raw.profile_owner_user_id, ""),
      nickname: name,
      email: displayText(raw.email, ""),
      role: displayText(raw.role, index === 0 ? "leader" : "player"),
      role_in_table: raw.role_in_table,
      status: raw.status,
      online: raw.online ?? raw.is_online ?? index < 3,
      selected_character_name: displayText(raw.selected_character_name || profile.name || profile.info?.name, name),
      portrait_url: displayText(raw.portrait_url || raw.avatar_url || profile.portrait_url || profile.avatar_url, ""),
      level: safeNumber(raw.level || profile.level || profile.info?.level, 1),
      class_name: displayText(raw.class_name || raw.class || profile.class_name || profile.info?.class, "Персонаж"),
      subclass: displayText(raw.subclass || profile.subclass || profile.info?.subclass || profile.info?.charSubclass, ""),
      race: displayText(raw.race || profile.race || profile.info?.race, ""),
      subrace: displayText(raw.subrace || profile.subrace || profile.info?.subrace, ""),
      background: displayText(raw.background || profile.background || profile.info?.background, ""),
      hp_current: safeNumber(raw.hp_current ?? profile.hp_current ?? profile.hp?.current, 10),
      hp_max: safeNumber(raw.hp_max ?? profile.hp_max ?? profile.hp?.max, 10),
      mp_current: safeNumber(raw.mp_current ?? profile.mp_current ?? profile.mp?.current, 0),
      mp_max: safeNumber(raw.mp_max ?? profile.mp_max ?? profile.mp?.max, 0),
      ac: safeNumber(raw.ac ?? raw.armor_class ?? profile.ac ?? profile.armor_class, 10),
      speed: Math.max(0, safeNumber(raw.speed ?? profile.speed ?? profile.vitality?.speed, 30)),
      temp_hp: Math.max(0, safeNumber(raw.temp_hp ?? profile.temp_hp ?? profile.vitality?.["hp-temp"], 0)),
      initiative: safeNumber(raw.initiative ?? profile.initiative, 0),
      proficiency_bonus: Math.max(0, safeNumber(raw.proficiency_bonus ?? raw.proficiency ?? profile.proficiency_bonus ?? profile.proficiency, 2)),
      abilities: cloneCombatProfileValue(raw.abilities || raw.stats || profile.abilities || profile.stats, {}),
      saves: cloneCombatProfileValue(raw.saves || profile.saves, {}),
      skills: cloneCombatProfileValue(raw.skills || profile.skills, {}),
      attacks: safeArray(raw.attacks || profile.attacksList || profile.weaponsList),
      spells: sanitizeMasterCombatSpellCollection(raw.spells || profile.spellCards || profile.spellsCards || profile.spellsList),
      spell_slots: safeArray(raw.spell_slots || raw.spellSlots),
      spell_slot_pools: safeArray(raw.spell_slot_pools),
      pact_magic: cloneCombatProfileValue(raw.pact_magic, null),
      spellcasting_profiles: safeArray(raw.spellcasting_profiles || raw.spellcasting?.classes),
      class_progression: safeArray(raw.class_progression || raw.combat_profile?.class_progression),
      hit_dice: safeArray(raw.hit_dice || raw.combat_profile?.hit_dice),
      spellcasting: cloneCombatProfileValue(raw.spellcasting, {}),
      combat_profile: cloneCombatProfileValue(raw.combat_profile || profile.combat_profile, {}),
      attacks_per_action: Math.max(1, safeNumber(raw.attacks_per_action ?? raw.combat_profile?.attacks_per_action, 1)),
      class_resources: safeArray(raw.class_resources || raw.combat_profile?.resources),
      class_resources_by_class: cloneCombatProfileValue(raw.class_resources_by_class || raw.combat_profile?.resources_by_class, {}),
      source_effects: cloneCombatProfileValue(raw.source_effects || raw.combat_profile?.source_effects, {}),
      item_actions: safeArray(raw.item_actions || raw.combat_profile?.item_actions),
      item_passives: safeArray(raw.item_passives || raw.combat_profile?.item_passives),
      lss_compiled: cloneCombatProfileValue(raw.lss_compiled || profile.__lssCompiled, {}),
      lss_readiness: cloneCombatProfileValue(raw.lss_readiness || raw.combat_profile?.readiness || profile.__lssImportAudit, {}),
      lss_bridge_mode: displayText(raw.lss_bridge_mode, raw.lss_compiled || profile.__lssCompiled ? "compiled" : "legacy"),
      features: safeArray(raw.features || raw.traits),
      visibility: { ...DEFAULT_VISIBILITY, ...(raw.visibility || {}) },
      sheet: profile,
      inventory: safeArray(raw.inventory || profile.inventory || profile.items),
      equipped_items: safeArray(raw.equipped_items || raw.equippedItems || profile.equipped_items || profile.equippedItems),
      buffs: safeArray(raw.buffs || raw.effects || profile.buffs || profile.effects),
      debuffs: safeArray(raw.debuffs || profile.debuffs),
      conditions: safeArray(raw.conditions || raw.statuses || profile.conditions || profile.statuses),
      resistances: safeArray(raw.resistances || profile.resistances),
      vulnerabilities: safeArray(raw.vulnerabilities || profile.vulnerabilities),
      immunities: safeArray(raw.immunities || profile.immunities),
      source_kind: "lss",
      notes: displayText(raw.notes, ""),
    };
  });
}

function normalizeTraders(list = []) {
  return safeArray(list).map((raw, index) => {
    if (typeof raw === "string") {
      return { id: makeId(`trader_${index}`), name: raw, status: "open", scene: "", reputation: 0 };
    }
    return {
      id: String(raw.id || raw.trader_id || makeId(`trader_${index}`)),
      name: displayText(raw.name || raw.title, `Торговец ${index + 1}`),
      type: displayText(raw.type || raw.specialty, "Торговец"),
      status: displayText(raw.status, "open"),
      scene: displayText(raw.scene || raw.location, ""),
      reputation: safeNumber(raw.reputation || raw.rep, 0),
      portrait_url: displayText(raw.portrait_url || raw.image, ""),
    };
  });
}

function normalizeGrants(list = []) {
  return safeArray(list).map((raw, index) => ({
    id: String(raw.id || makeId(`grant_${index}`)),
    target_member_id: String(raw.target_member_id || raw.member_id || ""),
    target_name: displayText(raw.target_name || raw.member_name, ""),
    type: displayText(raw.type, raw.gold ? "gold" : "item"),
    item_name: displayText(raw.item_name || raw.name, ""),
    quantity: safeNumber(raw.quantity || raw.qty, 1),
    gold: safeNumber(raw.gold || raw.amount, 0),
    reason: displayText(raw.reason, ""),
    created_at: raw.created_at || new Date().toISOString(),
  }));
}

function normalizeAccess(raw = {}) {
  return {
    scene: safeText(raw.scene, "party"),
    map: safeText(raw.map, "party"),
    quests: safeText(raw.quests, "party"),
    notes: safeText(raw.notes, "hidden"),
    inventory: safeText(raw.inventory, "hidden"),
    combat: safeText(raw.combat, "party"),
    journal: safeText(raw.journal, "party"),
    traders: safeText(raw.traders, "party"),
    bestiary: safeText(raw.bestiary, "hidden"),
  };
}

function normalizeEvent(raw = {}) {
  return {
    id: String(raw.id || makeId("event")),
    type: safeText(raw.type || raw.scope, "system"),
    combat_type: safeText(raw.combat_type || raw.event_type || raw.type, ""),
    title: safeText(raw.title || raw.label, "Событие"),
    description: safeText(raw.description || raw.summary || raw.details, ""),
    actor: safeText(raw.actor || raw.actor_name || raw.author || raw.user, "system"),
    target_name: safeText(raw.target_name || raw.target, ""),
    entry_id: String(raw.entry_id || raw.actor_entry_id || ""),
    target_entry_id: String(raw.target_entry_id || ""),
    round: Math.max(0, safeNumber(raw.round, 0)),
    dice: safeText(raw.dice, ""),
    total: raw.total ?? raw.roll_total ?? null,
    damage: safeNumber(raw.damage, 0),
    damage_type: safeText(raw.damage_type, ""),
    outcome: safeText(raw.outcome, ""),
    turn_resource: safeText(raw.turn_resource, ""),
    created_at: raw.created_at || raw.time || new Date().toISOString(),
    scope: safeText(raw.scope || raw.visibility, "gm"),
  };
}


// Round 39 combat parent helpers:
// combat.js теперь умеет отдавать payload по ресурсам хода и подсказку nextIndex.
// Здесь Master Room сохраняет этот state в столе, чтобы логика не терялась после render.
function makeDefaultTurnResources(speed = 30) {
  const movement = Math.max(0, safeNumber(speed, 30));
  return {
    action_available: true,
    bonus_action_available: true,
    reaction_available: true,
    free_action_available: true,
    object_interaction_available: true,
    movement_total: movement,
    movement_used: 0,
    movement_remaining: movement,
  };
}

function readCombatBool(value, fallback = true) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (["1", "true", "yes", "да", "ready", "available", "доступно"].includes(raw)) return true;
    if (["0", "false", "no", "нет", "spent", "used", "done", "потрачено"].includes(raw)) return false;
  }
  return fallback;
}

function normalizeMasterTurnResources(source = {}, speed = 30) {
  const base = makeDefaultTurnResources(speed);
  const raw = source && typeof source === "object" ? source : {};
  const turn = raw.turn_resources || raw.turnResources || raw.resources || {};
  const total = Math.max(0, safeNumber(turn.movement_total ?? turn.movement ?? raw.speed ?? speed, base.movement_total));
  const used = Math.max(0, safeNumber(turn.movement_used ?? turn.used_movement, 0));
  const remaining = turn.movement_remaining === undefined
    ? Math.max(0, total - used)
    : Math.max(0, safeNumber(turn.movement_remaining, total));

  return {
    action_available: readCombatBool(turn.action_available ?? turn.action, base.action_available),
    bonus_action_available: readCombatBool(turn.bonus_action_available ?? turn.bonus_action ?? turn.bonus, base.bonus_action_available),
    reaction_available: readCombatBool(turn.reaction_available ?? turn.reaction, base.reaction_available),
    free_action_available: readCombatBool(turn.free_action_available ?? turn.free_action, base.free_action_available),
    object_interaction_available: readCombatBool(turn.object_interaction_available ?? turn.object_interaction, base.object_interaction_available),
    movement_total: total,
    movement_used: used,
    movement_remaining: remaining,
  };
}


// Round 44: базовая логика движения как у пошагового боя: скорость существа,
// состояние/дебаффы, рывок, отступление, трудная местность и остаток movement.
function normalizeCombatConditionKey(value = "") {
  const raw = displayText(value, "").toLowerCase();
  if (!raw) return "";
  if (raw.includes("dead") || raw.includes("мертв") || raw.includes("убит") || raw.includes("выбыл")) return "dead";
  const knockoutWord = /(^|[\s,;:()])(?:нок|нокаут|нокдаун|knockout|knocked out)(?=$|[\s,;:()])/i.test(raw);
  if (raw.includes("down") || raw.includes("unconscious") || raw.includes("без созн") || knockoutWord) return "unconscious";
  if (raw.includes("paraly") || raw.includes("паралич")) return "paralyzed";
  if (raw.includes("stun") || raw.includes("оглуш")) return "stunned";
  if (raw.includes("grappl") || raw.includes("схвачен") || raw.includes("захвачен")) return "grappled";
  if (raw.includes("restrain") || raw.includes("опутан") || raw.includes("скован")) return "restrained";
  if (raw.includes("prone") || raw.includes("леж") || raw.includes("сбит")) return "prone";
  if (raw.includes("slow") || raw.includes("замед")) return "slowed";
  if (raw.includes("difficult") || raw.includes("трудн") || raw.includes("сложн") || raw.includes("болот") || raw.includes("гряз")) return "difficult_terrain";
  if (raw.includes("haste") || raw.includes("ускор")) return "hasted";
  if (raw.includes("fly") || raw.includes("полет") || raw.includes("летит")) return "flying";
  if (raw.includes("disengage") || raw.includes("отступ")) return "disengaged";
  return raw.replace(/\s+/g, "_").slice(0, 40);
}

function getCombatConditionKeys(entry = {}) {
  const out = new Set();
  const push = (value) => {
    if (value === null || value === undefined || value === "") return;
    if (Array.isArray(value)) {
      value.forEach(push);
      return;
    }
    if (typeof value === "object") {
      push(value.key || value.id || value.name || value.title || value.label || value.condition || value.type || value.status);
      return;
    }
    const key = normalizeCombatConditionKey(value);
    if (key) out.add(key);
  };
  push(entry.status);
  push(entry.conditions);
  push(entry.buffs);
  push(entry.effects);
  push(entry.debuffs);
  push(entry.turn_flags?.condition);
  return Array.from(out);
}

function terrainLooksDifficult(scene = {}, token = {}) {
  const haystack = [scene.terrain, scene.surface, scene.light, token.terrain].map((item) => displayText(item, "").toLowerCase()).join(" ");
  return ["difficult", "rough", "трудн", "сложн", "болот", "гряз", "лед", "камн", "завал"].some((word) => haystack.includes(word));
}

function getMovementRuleState(entry = {}, scene = {}) {
  const baseSpeed = Math.max(0, safeNumber(entry.speed, 30));
  const turn = normalizeMasterTurnResources(entry, baseSpeed);
  const token = normalizeCombatSceneToken(entry, 0, entry.type);
  const flags = entry.turn_flags && typeof entry.turn_flags === "object" ? entry.turn_flags : {};
  const conditions = getCombatConditionKeys(entry);
  const has = (key) => conditions.includes(key);
  const reasons = [];
  let effectiveSpeed = baseSpeed;
  let costMultiplier = 1;
  let hardStop = false;

  if (isDeadEnemyCombatEntry(entry) || has("dead") || has("unconscious") || has("paralyzed") || has("stunned")) {
    hardStop = true;
    effectiveSpeed = 0;
    reasons.push("движение заблокировано состоянием");
  }
  if (!hardStop && (has("grappled") || has("restrained"))) {
    hardStop = true;
    effectiveSpeed = 0;
    reasons.push("скорость 0: схвачен/скован");
  }
  if (!hardStop && has("slowed")) {
    effectiveSpeed = Math.max(0, Math.floor(effectiveSpeed / 2));
    reasons.push("замедление: скорость ×1/2");
  }
  if (!hardStop && has("hasted")) {
    effectiveSpeed = Math.max(effectiveSpeed, baseSpeed * 2);
    reasons.push("ускорение: скорость увеличена");
  }
  if (!hardStop && (has("difficult_terrain") || terrainLooksDifficult(scene, token))) {
    costMultiplier = 2;
    reasons.push("трудная местность: движение стоит ×2");
  }
  if (has("prone")) reasons.push("лежит: вставание стоит половину скорости");
  if (flags.dashed) reasons.push(`рывок уже применён: ${safeNumber(flags.dashed, 1)} раз`);
  if (flags.disengaged) reasons.push("отступление активно: без провокации атак возможности");

  return {
    baseSpeed,
    effectiveSpeed: Math.max(0, effectiveSpeed),
    movementTotal: safeNumber(turn.movement_total, baseSpeed),
    movementUsed: safeNumber(turn.movement_used, 0),
    movementRemaining: hardStop ? 0 : Math.max(0, safeNumber(turn.movement_remaining, effectiveSpeed)),
    costMultiplier,
    hardStop,
    hasProne: has("prone"),
    disengaged: Boolean(flags.disengaged),
    dashed: safeNumber(flags.dashed, 0),
    reasons,
    conditions,
    flags,
  };
}

function movementRuleBadges(rule = {}) {
  const items = [];
  items.push(`<span>скорость ${escapeHtml(String(rule.baseSpeed || 0))} фт.</span>`);
  if (safeNumber(rule.effectiveSpeed, 0) !== safeNumber(rule.baseSpeed, 0)) items.push(`<span>эффективно ${escapeHtml(String(rule.effectiveSpeed || 0))} фт.</span>`);
  if (safeNumber(rule.costMultiplier, 1) > 1) items.push(`<span>стоимость ×${escapeHtml(String(rule.costMultiplier))}</span>`);
  if (rule.disengaged) items.push(`<span>отступление</span>`);
  if (rule.hardStop) items.push(`<span>движение заблокировано</span>`);
  return `<div class="master-runtime-move-rule-badges">${items.join("")}</div>`;
}

function getMovementCost(distance = 5, rule = {}, direction = "e") {
  const dir = displayText(direction, "e").toLowerCase();
  const base = Math.max(0, safeNumber(distance, 5));
  const verticalOnly = dir === "up" || dir === "down";
  const multiplier = verticalOnly ? 1 : Math.max(1, safeNumber(rule.costMultiplier, 1));
  return Math.ceil(base * multiplier);
}

function spendMovementActionResource(turn = {}, resource = "action") {
  const next = { ...turn };
  if (resource === "action") {
    if (!next.action_available) return { ok: false, turn: next, message: "Основное действие уже потрачено" };
    next.action_available = false;
    return { ok: true, turn: next };
  }
  if (resource === "bonus_action") {
    if (!next.bonus_action_available) return { ok: false, turn: next, message: "Бонусное действие уже потрачено" };
    next.bonus_action_available = false;
    return { ok: true, turn: next };
  }
  if (resource === "reaction") {
    if (!next.reaction_available) return { ok: false, turn: next, message: "Реакция уже потрачена" };
    next.reaction_available = false;
    return { ok: true, turn: next };
  }
  return { ok: true, turn: next };
}

function removeCombatCondition(entry = {}, conditionKey = "") {
  const key = normalizeCombatConditionKey(conditionKey);
  entry.conditions = safeArray(entry.conditions).filter((item) => normalizeCombatConditionKey(item?.name || item?.title || item?.key || item) !== key);
  entry.buffs = safeArray(entry.buffs).filter((item) => normalizeCombatConditionKey(item?.name || item?.title || item?.key || item) !== key);
  entry.effects = safeArray(entry.effects).filter((item) => normalizeCombatConditionKey(item?.name || item?.title || item?.key || item) !== key);
  if (normalizeCombatConditionKey(entry.status) === key) entry.status = "ready";
  return entry;
}

function inferCombatEntityKind(entry = {}) {
  const kind = displayText(entry.entity_kind || entry.kind, "").toLowerCase();
  if (["enemy", "monster", "hostile"].includes(kind)) return "enemy";
  if (["character", "member", "player", "ally", "friendly"].includes(kind)) return "character";
  const type = displayText(entry.type || entry.entry_type, "").toLowerCase();
  if (["enemy", "monster", "hostile"].includes(type)) return "enemy";
  return "character";
}

function normalizeCombatDisposition(entry = {}) {
  // Принадлежность существа — отдельный постоянный слой. Состояния вроде
  // оглушения, нокаута, текущего хода или выбранной цели не должны превращать
  // врага в союзника и не должны определять его базовый цвет.
  const raw = displayText(
    entry.disposition || entry.attitude || entry.relationship || entry.allegiance || entry.side,
    "",
  ).toLowerCase();

  if (["hostile", "enemy", "foe", "враг", "враждебный", "враждебная", "враждебное"].includes(raw)) return "hostile";
  if (["ally", "friendly", "friend", "party", "союзник", "дружественный", "дружественная"].includes(raw)) return "ally";
  if (["neutral", "нейтральный", "нейтральная", "нейтральное"].includes(raw)) return "neutral";

  if (inferCombatEntityKind(entry) === "enemy") return "hostile";
  if (entry.membership_id || ["member", "character", "player"].includes(displayText(entry.type, "").toLowerCase())) return "ally";
  return "neutral";
}

function getCombatSideClass(entry = {}) {
  const disposition = normalizeCombatDisposition(entry);
  if (disposition === "hostile") return "enemy hostile";
  if (disposition === "ally") return "ally friendly";
  return "neutral";
}

function deriveMasterCombatStatus(entry = {}) {
  const raw = displayText(entry.status, "").trim().toLowerCase();
  const hpCurrent = safeNumber(entry.hp_current ?? entry.hp?.current, 1);
  const hpMax = safeNumber(entry.hp_max ?? entry.hp?.max, 0);
  if (hpMax > 0 && hpCurrent <= 0) {
    return inferCombatEntityKind(entry) === "enemy" ? "dead" : "down";
  }
  // Если существо снова получило HP, старый terminal-статус не должен навсегда
  // удерживать его мёртвым/лежащим после лечения или GM-воскрешения.
  if (["dead", "killed", "defeated", "down", "unconscious", "dying"].includes(raw)) return "ready";
  return raw || "ready";
}

function isDeadEnemyCombatEntry(entry = {}) {
  const kind = inferCombatEntityKind(entry);
  const status = displayText(entry.status, "").toLowerCase();
  return kind === "enemy" && (status === "dead" || status === "killed" || status === "defeated" || safeNumber(entry.hp_current, 1) <= 0);
}

function isEligibleCombatTurn(entry = {}) {
  // Врагов с 0 HP пропускаем. Игроков/персонажей с 0 HP оставляем в очереди:
  // позже сюда лягут спасброски смерти, помощь и лечение.
  return !isDeadEnemyCombatEntry(entry);
}

function resetCombatEntryTurnResources(entry = {}) {
  const turn = makeDefaultTurnResources(safeNumber(entry.speed, 30));
  const isDownCharacter = inferCombatEntityKind(entry) !== "enemy" && safeNumber(entry.hp_current, 1) <= 0;

  // Персонаж с 0 HP остаётся в инициативе для будущих спасбросков смерти,
  // но не получает обычное действие, бонусное действие, реакцию и движение.
  if (isDownCharacter) {
    turn.action_available = false;
    turn.bonus_action_available = false;
    turn.reaction_available = false;
    turn.free_action_available = false;
    turn.object_interaction_available = false;
    turn.movement_total = 0;
    turn.movement_used = 0;
    turn.movement_remaining = 0;
    turn.down_turn = true;
  }

  entry.turn_resources = turn;
  // Флаги рывка/отступления живут только в пределах текущего хода.
  entry.turn_flags = {};
  return entry;
}


function normalizeSceneWallList(raw = []) {
  return safeArray(raw).map((item, index) => {
    const source = item && typeof item === "object" ? item : {};
    return {
      id: String(source.id || makeId(`wall_${index}`)),
      label: displayText(source.label || source.name, `Стена ${index + 1}`),
      x1: safeNumber(source.x1 ?? source.from?.x, 0),
      y1: safeNumber(source.y1 ?? source.from?.y, 0),
      x2: safeNumber(source.x2 ?? source.to?.x, 5),
      y2: safeNumber(source.y2 ?? source.to?.y, 5),
      height: Math.max(0, safeNumber(source.height ?? source.height_ft, 10)),
      blocks_vision: readCombatBool(source.blocks_vision ?? source.opaque, true),
      blocks_movement: readCombatBool(source.blocks_movement ?? source.solid, true),
    };
  });
}

function normalizeSceneObstacleList(raw = []) {
  return safeArray(raw).map((item, index) => {
    const source = item && typeof item === "object" ? item : {};
    return {
      id: String(source.id || makeId(`obstacle_${index}`)),
      label: displayText(source.label || source.name, `Препятствие ${index + 1}`),
      x: safeNumber(source.x ?? source.left, 0),
      y: safeNumber(source.y ?? source.top, 0),
      width: Math.max(1, safeNumber(source.width ?? source.w, 5)),
      height: Math.max(1, safeNumber(source.height ?? source.h, 5)),
      elevation: safeNumber(source.elevation ?? source.z, 0),
      object_height: Math.max(0, safeNumber(source.object_height ?? source.height_ft, 5)),
      cover: displayText(source.cover || source.cover_type, "half"),
      blocks_vision: readCombatBool(source.blocks_vision ?? source.opaque, false),
      blocks_movement: readCombatBool(source.blocks_movement ?? source.solid, true),
    };
  });
}

function normalizeSceneLightList(raw = []) {
  return safeArray(raw).map((item, index) => {
    const source = item && typeof item === "object" ? item : {};
    return {
      id: String(source.id || makeId(`light_${index}`)),
      label: displayText(source.label || source.name, `Источник света ${index + 1}`),
      x: safeNumber(source.x ?? source.position?.x, 0),
      y: safeNumber(source.y ?? source.position?.y, 0),
      z: safeNumber(source.z ?? source.position?.z, 0),
      bright_radius_ft: Math.max(0, safeNumber(source.bright_radius_ft ?? source.bright ?? source.radius_bright, 20)),
      dim_radius_ft: Math.max(0, safeNumber(source.dim_radius_ft ?? source.dim ?? source.radius_dim, 40)),
      color: displayText(source.color, "#f3c86b"),
      active: readCombatBool(source.active, true),
      magical: readCombatBool(source.magical, false),
    };
  });
}

function normalizeSceneZoneList(raw = []) {
  return safeArray(raw).map((item, index) => {
    const source = item && typeof item === "object" ? item : {};
    return {
      ...source,
      id: String(source.id || makeId(`zone_${index}`)),
      label: displayText(source.label || source.name, `Зона ${index + 1}`),
      type: displayText(source.type || source.zone_type, "zone"),
      shape: displayText(source.shape, "rect"),
      x: safeNumber(source.x ?? source.left ?? source.center?.x, 0),
      y: safeNumber(source.y ?? source.top ?? source.center?.y, 0),
      width: Math.max(1, safeNumber(source.width ?? source.w ?? source.radius * 2, 5)),
      height: Math.max(1, safeNumber(source.height ?? source.h ?? source.radius * 2, 5)),
      radius: Math.max(0, safeNumber(source.radius, 0)),
      magical: readCombatBool(source.magical, /magical/i.test(displayText(source.type || source.zone_type, ""))),
      blocks_vision: readCombatBool(source.blocks_vision, /darkness|тьм/i.test(displayText(source.type || source.zone_type, ""))),
    };
  });
}

function normalizeMasterScene(raw = {}, tableLike = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const tableScene = tableLike?.scene || tableLike?.active_scene || tableLike?.title || "Сцена боя";
  const width = Math.max(20, safeNumber(source.width ?? source.map_width ?? source.grid_width ?? 120, 120));
  const height = Math.max(20, safeNumber(source.height ?? source.map_height ?? source.grid_height ?? 80, 80));
  return {
    map_name: safeText(source.map_name || source.name || source.title || tableScene, tableScene),
    map_url: safeText(source.map_url || source.image_url || source.background_url || source.url, ""),
    grid_enabled: readCombatBool(source.grid_enabled ?? source.grid ?? true, true),
    grid_size_ft: Math.max(1, safeNumber(source.grid_size_ft ?? source.grid_size ?? source.cell_size ?? 5, 5)),
    width,
    height,
    vision_radius_ft: Math.max(1, safeNumber(source.vision_radius_ft ?? source.vision_max_ft, 30)),
    visibility_mode: safeText(source.visibility_mode || source.fog_mode || "party", "party"),
    light: safeText(source.light || source.lighting || "обычное освещение", "обычное освещение"),
    terrain: safeText(source.terrain || source.surface || "обычная поверхность", "обычная поверхность"),
    elevation_mode: safeText(source.elevation_mode || "manual", "manual"),
    cover_mode: safeText(source.cover_mode || "hybrid", "hybrid"),
    diagonal_rule: safeText(source.diagonal_rule || source.diagonals || "grid", "grid"),
    walls: normalizeSceneWallList(source.walls || source.wall_segments),
    obstacles: normalizeSceneObstacleList(source.obstacles || source.cover_objects),
    light_sources: normalizeSceneLightList(source.light_sources || source.lights),
    zones: normalizeSceneZoneList(source.zones || source.effects || source.areas),
  };
}

function normalizeCombatScene(raw = {}, table = null) {
  const base = normalizeMasterScene(table?.scene_state || {}, table || {});
  const source = raw && typeof raw === "object" ? raw : {};
  return normalizeMasterScene({ ...base, ...source }, table || {});
}

function normalizeCombatSceneToken(raw = {}, index = 0, type = "member") {
  const source = raw && typeof raw === "object" ? raw : {};
  const position = source.scene_state || source.position || source.map_position || source.scene || {};
  const isEnemy = String(type || source.type || source.entity_kind || "").toLowerCase().includes("enemy");
  const fallbackX = isEnemy ? 72 + ((index % 4) * 6) : 14 + ((index % 4) * 7);
  const fallbackY = isEnemy ? 22 + (Math.floor(index / 4) * 9) : 58 + (Math.floor(index / 4) * 8);
  return {
    x: safeNumber(position.x ?? position.grid_x ?? position.left ?? source.x ?? source.position_x, fallbackX),
    y: safeNumber(position.y ?? position.grid_y ?? position.top ?? source.y ?? source.position_y, fallbackY),
    z: safeNumber(position.z ?? position.height ?? position.elevation ?? source.z ?? source.elevation, 0),
    facing: safeText(position.facing || source.facing || "", ""),
    cover: safeText(position.cover || source.cover || "none", "none"),
    terrain: safeText(position.terrain || source.terrain || "normal", "normal"),
    visible_to_players: readCombatBool(position.visible_to_players ?? source.visible_to_players ?? (!isEnemy), !isEnemy),
    hidden: readCombatBool(position.hidden ?? source.hidden, false),
    ...(position.known_position !== undefined || source.known_position !== undefined
      ? { known_position: readCombatBool(position.known_position ?? source.known_position, false) }
      : {}),
    detected_by: safeArray(position.detected_by || source.detected_by),
    revealed: readCombatBool(position.revealed ?? source.revealed, false),
    movement_mode: safeText(position.movement_mode || source.movement_mode || "walk", "walk"),
  };
}

function clampSceneNumber(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, safeNumber(value, min)));
}

function getSceneGridSize(scene = {}) {
  return Math.max(1, safeNumber(scene.grid_size_ft, 5));
}

function snapSceneCoordinate(value, scene = {}, axis = "x") {
  const grid = getSceneGridSize(scene);
  const max = axis === "y" ? Math.max(grid, safeNumber(scene.height, 80)) : Math.max(grid, safeNumber(scene.width, 120));
  const snapped = Math.round(safeNumber(value, grid) / grid) * grid;
  return clampSceneNumber(snapped, 0, max);
}

function snapScenePosition(position = {}, scene = {}) {
  return {
    ...position,
    x: snapSceneCoordinate(position.x, scene, "x"),
    y: snapSceneCoordinate(position.y, scene, "y"),
    z: Math.round(safeNumber(position.z, 0) / getSceneGridSize(scene)) * getSceneGridSize(scene),
  };
}

function getCombatEntryFootprintCells(entry = {}) {
  const raw = displayText(
    entry.size || entry.creature_size || entry.snapshot?.size || entry.bestiary_summary?.size || entry.statblock?.size,
    "medium",
  ).toLowerCase();
  if (/(gargantuan|исполин|колосс)/i.test(raw)) return 4;
  if (/(huge|огромн)/i.test(raw)) return 3;
  if (/(large|больш)/i.test(raw)) return 2;
  return 1;
}

function getCombatEntryFootprintRect(entry = {}, position = {}, scene = {}) {
  const cells = getCombatEntryFootprintCells(entry);
  const footprint = cells * getSceneGridSize(scene);
  const half = footprint / 2;
  return {
    left: safeNumber(position.x, 0) - half,
    right: safeNumber(position.x, 0) + half,
    top: safeNumber(position.y, 0) - half,
    bottom: safeNumber(position.y, 0) + half,
    z: safeNumber(position.z, 0),
    cells,
    footprint,
  };
}

function sceneRectsOverlap(a, b, grid = 5) {
  if (Math.abs(safeNumber(a.z, 0) - safeNumber(b.z, 0)) >= Math.max(1, grid)) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function findCombatSceneCollision(entries = [], movingEntry = null, destination = {}, scene = {}) {
  if (!movingEntry) return null;
  const movingRect = getCombatEntryFootprintRect(movingEntry, destination, scene);
  return safeArray(entries).find((other) => {
    if (!other || String(other.entry_id || "") === String(movingEntry.entry_id || "")) return false;
    const otherPosition = snapScenePosition(normalizeCombatSceneToken(other, 0, other.type), scene);
    const otherRect = getCombatEntryFootprintRect(other, otherPosition, scene);
    return sceneRectsOverlap(movingRect, otherRect, getSceneGridSize(scene));
  }) || null;
}

function findNearestFreeScenePosition(entries = [], movingEntry = null, desired = {}, scene = {}) {
  const grid = getSceneGridSize(scene);
  const base = snapScenePosition(desired, scene);
  if (!findCombatSceneCollision(entries, movingEntry, base, scene)) return base;
  const maxRadius = Math.max(Math.ceil(safeNumber(scene.width, 120) / grid), Math.ceil(safeNumber(scene.height, 80) / grid));
  for (let radius = 1; radius <= maxRadius; radius += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const candidate = snapScenePosition({ ...base, x: base.x + dx * grid, y: base.y + dy * grid }, scene);
        if (!findCombatSceneCollision(entries, movingEntry, candidate, scene)) return candidate;
      }
    }
  }
  return base;
}

function snapMovementDistance(distance = 5, scene = {}) {
  const grid = getSceneGridSize(scene);
  return Math.max(grid, Math.round(Math.max(1, safeNumber(distance, grid)) / grid) * grid);
}

function sceneTokenInitial(entry = {}) {
  const text = displayText(entry.name || entry.player_name, "?").trim();
  return escapeHtml((text[0] || "?").toUpperCase());
}

// Приведение локального боевого снимка к совместимой форме перед действиями и рендером.
function normalizeCombat(raw = {}, table = null) {
  const source = raw && typeof raw === "object" ? raw : {};
  const memberEntries = table ? safeArray(table.members).map((member, index) => {
    const entry = {
      entry_id: `member:${member.id}`,
      membership_id: member.id,
      profile_binding_id: displayText(member.profile_binding_id, ""),
      profile_character_id: displayText(member.profile_character_id, ""),
      profile_fingerprint: displayText(member.profile_fingerprint, ""),
      profile_revision: displayText(member.profile_revision, ""),
      profile_owner_user_id: displayText(member.profile_owner_user_id, ""),
      type: "member",
      entity_kind: "character",
      disposition: "ally",
      name: member.selected_character_name || member.nickname,
      player_name: member.nickname,
      portrait_url: member.portrait_url,
      initiative: safeNumber(member.initiative, 0) + (20 - index),
      hp_current: safeNumber(member.hp_current, 10),
      hp_max: safeNumber(member.hp_max, 10),
      ac: safeNumber(member.ac, 10),
      speed: safeNumber(member.speed, 30),
      status: displayText(member.status, "ready"),
      conditions: safeArray(cloneCombatProfileValue(member.conditions, [])),
      source_kind: "lss",
      source: "lss",
      entity_kind: "character",
      sheet: cloneCombatProfileValue(member.sheet, {}),
      level: safeNumber(member.level, 1),
      class_name: displayText(member.class_name, ""),
      subclass: displayText(member.subclass, ""),
      race: displayText(member.race, ""),
      subrace: displayText(member.subrace, ""),
      background: displayText(member.background, ""),
      temp_hp: safeNumber(member.temp_hp, 0),
      proficiency_bonus: safeNumber(member.proficiency_bonus, 2),
      abilities: cloneCombatProfileValue(member.abilities, {}),
      saves: cloneCombatProfileValue(member.saves, {}),
      skills: cloneCombatProfileValue(member.skills, {}),
      attacks: safeArray(cloneCombatProfileValue(member.attacks, [])),
      spells: sanitizeMasterCombatSpellCollection(cloneCombatProfileValue(member.spells, [])),
      spell_slots: normalizeMasterRuntimeSpellSlots(member.spell_slots),
      spell_slot_pools: safeArray(cloneCombatProfileValue(member.spell_slot_pools, [])),
      pact_magic: cloneCombatProfileValue(member.pact_magic, null),
      spellcasting_profiles: safeArray(cloneCombatProfileValue(member.spellcasting_profiles || member.spellcasting?.classes, [])),
      class_progression: safeArray(cloneCombatProfileValue(member.class_progression || member.combat_profile?.class_progression, [])),
      hit_dice: safeArray(cloneCombatProfileValue(member.hit_dice || member.combat_profile?.hit_dice, [])),
      spells_meta: cloneCombatProfileValue(member.spells_meta, {}),
      spellcasting: cloneCombatProfileValue(member.spellcasting, {}),
      concentration: cloneCombatProfileValue(member.concentration, null),
      combat_profile: cloneCombatProfileValue(member.combat_profile, {}),
      attacks_per_action: Math.max(1, safeNumber(member.attacks_per_action ?? member.combat_profile?.attacks_per_action, 1)),
      class_resources: safeArray(cloneCombatProfileValue(member.class_resources || member.combat_profile?.resources, [])),
      class_resources_by_class: cloneCombatProfileValue(member.class_resources_by_class || member.combat_profile?.resources_by_class, {}),
      source_effects: cloneCombatProfileValue(member.source_effects || member.combat_profile?.source_effects, {}),
      item_actions: safeArray(cloneCombatProfileValue(member.item_actions || member.combat_profile?.item_actions, [])),
      item_passives: safeArray(cloneCombatProfileValue(member.item_passives || member.combat_profile?.item_passives, [])),
      lss_compiled: cloneCombatProfileValue(member.lss_compiled, {}),
      lss_readiness: cloneCombatProfileValue(member.lss_readiness || member.combat_profile?.readiness, {}),
      lss_bridge_mode: displayText(member.lss_bridge_mode, member.lss_compiled ? "compiled" : "legacy"),
      features: safeArray(cloneCombatProfileValue(member.features, [])),
      items: safeArray(cloneCombatProfileValue(member.inventory, [])),
      inventory: safeArray(cloneCombatProfileValue(member.inventory, [])),
      equipped_items: safeArray(cloneCombatProfileValue(member.equipped_items, [])),
      buffs: safeArray(cloneCombatProfileValue(member.buffs, [])),
      debuffs: safeArray(cloneCombatProfileValue(member.debuffs, [])),
      resistances: safeArray(cloneCombatProfileValue(member.resistances, [])),
      vulnerabilities: safeArray(cloneCombatProfileValue(member.vulnerabilities, [])),
      immunities: safeArray(cloneCombatProfileValue(member.immunities, [])),
      turn_flags: member.turn_flags && typeof member.turn_flags === "object" ? { ...member.turn_flags } : {},
      scene_state: normalizeCombatSceneToken(member, index, "member"),
    };
    entry.status = deriveMasterCombatStatus(entry);
    entry.turn_resources = normalizeMasterTurnResources(member, entry.speed);
    return entry;
  }) : [];

  const existing = safeArray(source.entries).map((entry, index) => {
    const type = safeText(entry.type || entry.entry_type, entry.membership_id ? "member" : "enemy");
    const normalized = {
      entry_id: String(entry.entry_id || entry.id || makeId(`combat_${index}`)),
      membership_id: entry.membership_id || null,
      profile_binding_id: displayText(entry.profile_binding_id, ""),
      profile_character_id: displayText(entry.profile_character_id, ""),
      profile_fingerprint: displayText(entry.profile_fingerprint, ""),
      profile_revision: displayText(entry.profile_revision, ""),
      profile_owner_user_id: displayText(entry.profile_owner_user_id, ""),
      type,
      name: displayText(entry.name, `Участник ${index + 1}`),
      player_name: displayText(entry.player_name, ""),
      portrait_url: displayText(entry.portrait_url || entry.avatar_url, ""),
      initiative: safeNumber(entry.initiative, 10),
      hp_current: safeNumber(entry.hp_current ?? entry.hp?.current, 10),
      hp_max: safeNumber(entry.hp_max ?? entry.hp?.max, 10),
      hp_formula: displayText(entry.hp_formula, ""),
      ac: safeNumber(entry.ac ?? entry.armor_class, 10),
      ac_raw: displayText(entry.ac_raw ?? entry.armor_class_raw, ""),
      speed: safeNumber(entry.speed, 30),
      status: displayText(entry.status, "ready"),
      conditions: safeArray(entry.conditions),
      source_kind: displayText(entry.source_kind || entry.source, type === "enemy" ? "bestiary/manual" : "lss"),
      source: displayText(entry.source, type === "enemy" ? "manual" : "lss"),
      entity_kind: displayText(entry.entity_kind, type === "enemy" ? "enemy" : "character"),
      disposition: normalizeCombatDisposition({ ...entry, type }),
      sheet: cloneCombatProfileValue(entry.sheet, {}),
      level: safeNumber(entry.level, 0),
      class_name: displayText(entry.class_name || entry.class, ""),
      subclass: displayText(entry.subclass, ""),
      race: displayText(entry.race || entry.species, ""),
      subrace: displayText(entry.subrace, ""),
      background: displayText(entry.background, ""),
      temp_hp: safeNumber(entry.temp_hp ?? entry.temporary_hp, 0),
      proficiency_bonus: safeNumber(entry.proficiency_bonus ?? entry.proficiency, 0),
      abilities: cloneCombatProfileValue(entry.abilities || entry.stats, {}),
      ability_modifiers: cloneCombatProfileValue(entry.ability_modifiers, {}),
      saves: cloneCombatProfileValue(entry.saves, {}),
      skills: cloneCombatProfileValue(entry.skills, {}),
      senses: entry.senses && typeof entry.senses === "object" && !Array.isArray(entry.senses)
        ? cloneCombatProfileValue(entry.senses, {})
        : safeArray(cloneCombatProfileValue(entry.senses, [])),
      senses_raw: safeArray(cloneCombatProfileValue(entry.senses_raw, [])),
      condition_immunities: safeArray(cloneCombatProfileValue(entry.condition_immunities, [])),
      attacks: safeArray(entry.attacks || entry.actions),
      actions: safeArray(cloneCombatProfileValue(entry.actions, [])),
      bonus_actions: safeArray(cloneCombatProfileValue(entry.bonus_actions, [])),
      reactions: safeArray(cloneCombatProfileValue(entry.reactions, [])),
      legendary_actions: safeArray(cloneCombatProfileValue(entry.legendary_actions, [])),
      mythic_actions: safeArray(cloneCombatProfileValue(entry.mythic_actions, [])),
      lair_actions: safeArray(cloneCombatProfileValue(entry.lair_actions, [])),
      traits: safeArray(cloneCombatProfileValue(entry.traits, [])),
      spells: sanitizeMasterCombatSpellCollection(entry.spells),
      spell_slots: normalizeMasterRuntimeSpellSlots(entry.spell_slots || entry.spellSlots),
      spell_slot_pools: safeArray(cloneCombatProfileValue(entry.spell_slot_pools, [])),
      pact_magic: cloneCombatProfileValue(entry.pact_magic, null),
      spellcasting_profiles: safeArray(cloneCombatProfileValue(entry.spellcasting_profiles || entry.spellcasting?.classes, [])),
      class_progression: safeArray(cloneCombatProfileValue(entry.class_progression || entry.combat_profile?.class_progression, [])),
      hit_dice: safeArray(cloneCombatProfileValue(entry.hit_dice || entry.combat_profile?.hit_dice, [])),
      spells_meta: cloneCombatProfileValue(entry.spells_meta, {}),
      spellcasting: cloneCombatProfileValue(entry.spellcasting, {}),
      concentration: cloneCombatProfileValue(entry.concentration, null),
      combat_profile: cloneCombatProfileValue(entry.combat_profile, {}),
      attacks_per_action: Math.max(1, safeNumber(entry.attacks_per_action ?? entry.combat_profile?.attacks_per_action, 1)),
      class_resources: safeArray(cloneCombatProfileValue(entry.class_resources || entry.combat_profile?.resources, [])),
      class_resources_by_class: cloneCombatProfileValue(entry.class_resources_by_class || entry.combat_profile?.resources_by_class, {}),
      source_effects: cloneCombatProfileValue(entry.source_effects || entry.combat_profile?.source_effects, {}),
      item_actions: safeArray(cloneCombatProfileValue(entry.item_actions || entry.combat_profile?.item_actions, [])),
      item_passives: safeArray(cloneCombatProfileValue(entry.item_passives || entry.combat_profile?.item_passives, [])),
      lss_compiled: cloneCombatProfileValue(entry.lss_compiled, {}),
      lss_readiness: cloneCombatProfileValue(entry.lss_readiness || entry.combat_profile?.readiness, {}),
      lss_bridge_mode: displayText(entry.lss_bridge_mode, entry.lss_compiled ? "compiled" : "legacy"),
      bestiary_adapter_version: safeNumber(entry.bestiary_adapter_version, 0),
      bestiary_contract_version: safeNumber(entry.bestiary_contract_version ?? entry.bestiary_compiled?.version, 0),
      bestiary_compiled: cloneCombatProfileValue(entry.bestiary_compiled || entry.bestiary_summary?.compiled, {}),
      bestiary_readiness: cloneCombatProfileValue(entry.bestiary_readiness || entry.bestiary_summary?.readiness, {}),
      multiattacks: safeArray(cloneCombatProfileValue(entry.multiattacks || entry.bestiary_summary?.multiattacks, [])),
      multiattack_count: Math.max(1, safeNumber(entry.multiattack_count ?? entry.bestiary_summary?.multiattack_count, 1)),
      monster_resources: safeArray(cloneCombatProfileValue(entry.monster_resources || entry.bestiary_summary?.resources, [])),
      monster_resources_by_id: cloneCombatProfileValue(entry.monster_resources_by_id, {}),
      legendary_action_points: cloneCombatProfileValue(entry.legendary_action_points, null),
      movement: cloneCombatProfileValue(entry.movement || entry.bestiary_summary?.movement, {}),
      defenses_contract: cloneCombatProfileValue(entry.defenses_contract || entry.bestiary_summary?.defenses_contract, {}),
      features: safeArray(entry.features || entry.traits),
      items: safeArray(entry.items || entry.inventory || entry.equipment),
      inventory: safeArray(entry.inventory || entry.items),
      equipped_items: safeArray(entry.equipped_items || entry.equippedItems),
      buffs: safeArray(entry.buffs || entry.effects),
      debuffs: safeArray(entry.debuffs),
      resistances: safeArray(entry.resistances),
      vulnerabilities: safeArray(entry.vulnerabilities),
      immunities: safeArray(entry.immunities),
      turn_flags: entry.turn_flags && typeof entry.turn_flags === "object" ? { ...entry.turn_flags } : {},
      bestiary_id: displayText(entry.bestiary_id || entry.codex_id || entry.source_id, ""),
      snapshot: entry.snapshot || entry.bestiary_snapshot || null,
      scene_state: normalizeCombatSceneToken(entry, index, type),
    };
    normalized.disposition = normalizeCombatDisposition(normalized);

    // Recovery pass: старые экземпляры Бестиария были добавлены через неверную
    // схему statblock.hp/statblock.ac и часто превращались в HP 10 / КД 10.
    // Если у записи есть исходный snapshot, аккуратно восстанавливаем только
    // явно дефолтные/пустые поля и структурированные боевые данные.
    if (normalized.disposition === "hostile" && normalized.snapshot && typeof normalized.snapshot === "object") {
      const summary = buildBestiaryCombatSummary(normalized.snapshot);
      const oldMax = safeNumber(entry.hp_max ?? entry.hp?.max, 10);
      const oldCurrent = safeNumber(entry.hp_current ?? entry.hp?.current, oldMax);
      const looksLikeLegacyHp = !entry.bestiary_adapter_version && oldMax === 10 && oldCurrent === 10 && summary.hp !== 10;
      const looksLikeLegacyAc = !entry.bestiary_adapter_version && safeNumber(entry.ac ?? entry.armor_class, 10) === 10 && summary.ac !== 10;
      if (looksLikeLegacyHp) {
        normalized.hp_max = summary.hp;
        normalized.hp_current = summary.hp;
      }
      if (looksLikeLegacyAc) normalized.ac = summary.ac;
      if (!safeNumber(entry.speed, 0) || (!entry.bestiary_adapter_version && safeNumber(entry.speed, 30) === 30 && summary.speed !== 30)) normalized.speed = summary.speed;
      const oldAttacks = safeArray(entry.attacks || entry.actions);
      const attacksAreLegacyText = !oldAttacks.length || oldAttacks.every((item) => typeof item === "string");
      if (attacksAreLegacyText && summary.attacks.length) normalized.attacks = summary.attacks;
      normalized.actions = safeArray(entry.actions).length ? normalized.actions : safeArray(summary.actions);
      normalized.bonus_actions = safeArray(entry.bonus_actions).length ? normalized.bonus_actions : safeArray(summary.bonus_actions);
      normalized.reactions = safeArray(entry.reactions).length ? normalized.reactions : safeArray(summary.reactions);
      normalized.legendary_actions = safeArray(entry.legendary_actions).length ? normalized.legendary_actions : safeArray(summary.legendary_actions);
      normalized.mythic_actions = safeArray(entry.mythic_actions).length ? normalized.mythic_actions : safeArray(summary.mythic_actions);
      normalized.lair_actions = safeArray(entry.lair_actions).length ? normalized.lair_actions : safeArray(summary.lair_actions);
      normalized.traits = safeArray(entry.traits).length ? normalized.traits : safeArray(summary.traits);
      normalized.features = safeArray(entry.features || entry.traits).length ? normalized.features : [
        ...safeArray(summary.traits),
        ...safeArray(summary.bonus_actions),
        ...safeArray(summary.reactions),
        ...safeArray(summary.legendary_actions),
      ];
      normalized.abilities = Object.keys(normalized.abilities || {}).length ? normalized.abilities : cloneCombatProfileValue(summary.abilities, {});
      normalized.saves = safeArray(normalized.saves).length ? normalized.saves : safeArray(summary.saves);
      normalized.skills = safeArray(normalized.skills).length ? normalized.skills : safeArray(summary.skills);
      normalized.resistances = safeArray(normalized.resistances).length ? normalized.resistances : safeArray(summary.resistances);
      normalized.vulnerabilities = safeArray(normalized.vulnerabilities).length ? normalized.vulnerabilities : safeArray(summary.vulnerabilities);
      normalized.immunities = safeArray(normalized.immunities).length ? normalized.immunities : safeArray(summary.immunities);
      normalized.condition_immunities = safeArray(entry.condition_immunities).length ? safeArray(entry.condition_immunities) : safeArray(summary.condition_immunities);
      normalized.senses = entry.senses && typeof entry.senses === "object" && !Array.isArray(entry.senses)
        ? cloneCombatProfileValue(entry.senses, {})
        : cloneCombatProfileValue(summary.senses_contract, {});
      normalized.senses_raw = safeArray(entry.senses_raw).length ? safeArray(entry.senses_raw) : safeArray(summary.senses);
      normalized.challenge_rating = displayText(entry.challenge_rating || summary.challenge, "");
      normalized.proficiency_bonus = safeNumber(entry.proficiency_bonus, summary.proficiency_bonus);
      normalized.bestiary_summary = summary;
      normalized.bestiary_contract_version = summary.bestiary_contract_version;
      normalized.bestiary_compiled = cloneCombatProfileValue(summary.compiled, {});
      normalized.bestiary_readiness = cloneCombatProfileValue(summary.readiness, {});
      normalized.multiattacks = safeArray(cloneCombatProfileValue(summary.multiattacks, []));
      normalized.multiattack_count = Math.max(1, safeNumber(summary.multiattack_count, 1));
      normalized.attacks_per_action = Math.max(1, safeNumber(summary.attacks_per_action, 1));
      normalized.monster_resources = safeArray(cloneCombatProfileValue(summary.resources, []));
      normalized.monster_resources_by_id = Object.fromEntries(normalized.monster_resources.map((resource) => [resource.id, resource]));
      normalized.legendary_action_points = cloneCombatProfileValue(normalized.monster_resources_by_id["legendary-action-points"], null);
      normalized.movement = cloneCombatProfileValue(summary.movement, {});
      normalized.defenses_contract = cloneCombatProfileValue(summary.defenses_contract, {});
      normalized.bestiary_adapter_version = 3;
    }

    // Старые сохранения могли иметь type="member" при entity_kind="enemy".
    // Исправляем только технический тип, не затрагивая статблок и состояние.
    if (normalized.disposition === "hostile") {
      normalized.type = "enemy";
      normalized.entity_kind = "enemy";
    }
    normalized.status = deriveMasterCombatStatus(normalized);
    normalized.turn_resources = normalizeMasterTurnResources(entry, normalized.speed);
    return normalized;
  });

  const merged = existing.length ? existing : memberEntries;
  const safeTurnIndex = Math.max(0, Math.min(merged.length ? merged.length - 1 : 0, safeNumber(source.turn_index, 0)));
  return {
    active: Boolean(source.active || merged.length),
    round: Math.max(1, safeNumber(source.round, 1)),
    turn_index: safeTurnIndex,
    entries: merged,
    scene: normalizeCombatScene(source.scene || source.scene_state || source.map || source.battlemap || {}, table),
    log: safeArray(source.log).map((item, index) => ({
      id: String(item.id || makeId(`log_${index}`)),
      event_type: displayText(item.event_type || item.type, "note"),
      entry_id: displayText(item.entry_id || item.actor_entry_id, ""),
      target_entry_id: displayText(item.target_entry_id, ""),
      actor_name: displayText(item.actor_name || item.actor, "system"),
      target_name: displayText(item.target_name || item.target, ""),
      reason: displayText(item.reason || item.title, "Событие"),
      summary: displayText(item.summary || item.description, ""),
      dice: displayText(item.dice, ""),
      modifier: safeNumber(item.modifier, 0),
      roll_total: item.roll_total ?? item.total ?? null,
      total: item.total ?? item.roll_total ?? null,
      damage: safeNumber(item.damage, 0),
      damage_type: displayText(item.damage_type, ""),
      outcome: displayText(item.outcome, ""),
      turn_resource: displayText(item.turn_resource, ""),
      round: Math.max(1, safeNumber(item.round, source.round || 1)),
      scope: displayText(item.scope || item.visibility, "public"),
      created_at: item.created_at || new Date().toISOString(),
    })),
    environment: source.environment || {
      location: table?.scene || "Сцена боя",
      light: normalizeCombatScene(source.scene || source.scene_state || source.map || {}, table).light,
      surface: normalizeCombatScene(source.scene || source.scene_state || source.map || {}, table).terrain,
      features: "сетка/позиции/видимость хранятся в combat.scene",
    },
    last_roll: source.last_roll || null,
    // Round 55: служебное состояние окон действий логова. Оно хранится внутри
    // combat, чтобы перезагрузка страницы не теряла точку возврата инициативы.
    lair_runtime: cloneCombatProfileValue(source.lair_runtime, {}),
    reaction_queue: cloneCombatProfileValue(source.reaction_queue, null),
  };
}

function getActiveTable() {
  // Round 38: activeTableId может быть специальным значением лобби.
  // Раньше null сразу падал обратно на первый стол, поэтому кнопка “к столам”
  // визуально не возвращала в поиск/список столов.
  if (String(MASTER_ROOM_STATE.activeTableId || "") === MASTER_ROOM_LOBBY_ID) return null;
  if (!MASTER_ROOM_STATE.activeTableId) return MASTER_ROOM_STATE.tables[0] || null;
  return MASTER_ROOM_STATE.tables.find((table) => String(table.id) === String(MASTER_ROOM_STATE.activeTableId)) || MASTER_ROOM_STATE.tables[0] || null;
}

const localViews = new WeakMap();

function ownsLocalTable(table) {
  if (!table || table.sharedCombatId) return false;
  const owner = String(table.owner_user_id || table.owner_id || table.created_by || "");
  const user = getCurrentUser();
  if ([user?.id,user?.email].some(id => id && String(id) === owner)) return true;
  return !MASTER_ROOM_API_SYNC_ENABLED && ["", "owner", "gm", "local", "legacy"].includes(owner.toLowerCase());
}

function canManageTable(table = getActiveTable()) {
  if (!table) return isGmRole();
  if (table.sharedCombatId) return Boolean(table.sharedCanManage);
  if (!ownsLocalTable(table)) return isGmRole();
  return localViews.get(table) ?? isGmRole();
}

function isVisibleAccessValue(value, canManage = false) {
  if (canManage) return true;
  const normalized = displayText(value, "party").toLowerCase();
  return ["public", "party", "player", "players", "open"].includes(normalized);
}

function canSeeMasterTab(tabKey, table = getActiveTable(), canManage = false) {
  if (!table) return tabKey === "table";
  if (canManage) return true;
  if (tabKey === "table") return true;
  if (tabKey === "party") return false; // Состав уже показан на сцене.
  if (tabKey === "access") return false;
  if (tabKey === "grants") return false;
  if (tabKey === "traders") return isVisibleAccessValue(table.access?.traders, false);
  if (tabKey === "combat") return isVisibleAccessValue(table.access?.combat, false);
  if (tabKey === "journal") return isVisibleAccessValue(table.access?.journal, false);
  if (tabKey === "notes") return isVisibleAccessValue(table.access?.notes, false);
  return true;
}

function getVisibleMasterTabs(table = getActiveTable(), canManage = false) {
  return MASTER_TABS.filter((tab) => canSeeMasterTab(tab.key, table, canManage));
}

function normalizeMasterActiveTab(table = getActiveTable(), canManage = false) {
  if (!table) return "table";
  if (MASTER_ROOM_STATE.activeTab === "characters") MASTER_ROOM_STATE.activeTab = "party";
  const visible = getVisibleMasterTabs(table, canManage);
  const keys = new Set(visible.map((tab) => tab.key));
  if (!keys.has(MASTER_ROOM_STATE.activeTab)) MASTER_ROOM_STATE.activeTab = "table";
  return MASTER_ROOM_STATE.activeTab;
}

function canSeeMasterNote(note = {}, table = getActiveTable(), canManage = false) {
  if (canManage) return true;
  const scope = displayText(note.scope, "gm").toLowerCase();
  if (["public", "party", "open"].includes(scope)) return true;
  if (["gm", "master", "hidden", "private_gm"].includes(scope)) return false;
  if (["player", "private", "personal"].includes(scope)) {
    const user = getCurrentUser();
    const keys = [String(user?.id || ""), String(user?.email || ""), String(user?.nickname || "")].filter(Boolean);
    return keys.includes(String(note.author_id || "")) || keys.includes(String(note.author || ""));
  }
  return false;
}

function getVisibleMasterNotes(table = getActiveTable(), canManage = false) {
  return safeArray(table?.notes).filter((note) => canSeeMasterNote(note, table, canManage));
}

function canSeeMasterEvent(event = {}, table = getActiveTable(), canManage = false) {
  if (canManage) return true;
  const scope = displayText(event.scope || event.visibility, "public").toLowerCase();
  if (["gm", "master", "hidden", "private_gm"].includes(scope)) return false;
  if (["public", "party", "player", "players", "open"].includes(scope)) return true;
  return isVisibleAccessValue(table?.access?.journal, false);
}

function getVisibleMasterEvents(table = getActiveTable(), canManage = false) {
  return safeArray(table?.events).filter((event) => canSeeMasterEvent(event, table, canManage));
}

function getCurrentMember(table = getActiveTable()) {
  const user = getCurrentUser();
  const userKeys = [String(user?.id || ""), String(user?.email || ""), String(user?.nickname || "")].filter(Boolean);
  return safeArray(table?.members).find((member) =>
    userKeys.includes(String(member.user_id || "")) ||
    userKeys.includes(String(member.email || "")) ||
    userKeys.includes(String(member.nickname || ""))
  ) || null;
}

function unwrapCombatProfileValue(value, fallback = "") {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value;
  for (const key of ["value", "current", "score", "total", "name", "label", "text"]) {
    if (value[key] !== undefined && value[key] !== value) return unwrapCombatProfileValue(value[key], fallback);
  }
  return value;
}

function cloneCombatProfileValue(value, fallback = {}) {
  if (!value || typeof value !== "object") return fallback;
  const seen = new WeakSet();
  try {
    return JSON.parse(JSON.stringify(value, (key, item) => {
      if (key === "__lssRoot") return undefined;
      if (item && typeof item === "object") {
        if (seen.has(item)) return undefined;
        seen.add(item);
      }
      return item;
    }));
  } catch (_) {
    if (Array.isArray(value)) return value.slice();
    return { ...value, __lssRoot: undefined };
  }
}


function stableMasterProfileValue(value) {
  if (Array.isArray(value)) return value.map(stableMasterProfileValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((acc, key) => {
    if (["generated_at", "resolved_at", "updated_at", "profile_updated_at", "__lssRoot"].includes(key)) return acc;
    acc[key] = stableMasterProfileValue(value[key]);
    return acc;
  }, {});
}

function hashMasterProfileValue(value) {
  const raw = JSON.stringify(stableMasterProfileValue(value));
  let hash = 2166136261;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function getMasterProfileIdentity(snapshot = {}) {
  const compiled = snapshot?.lss_compiled && typeof snapshot.lss_compiled === "object" ? snapshot.lss_compiled : {};
  const identity = compiled.identity && typeof compiled.identity === "object" ? compiled.identity : {};
  const progression = safeArray(snapshot.class_progression || compiled.progression?.classes).map((row) => ({
    class_id: displayText(row?.class_id || row?.id, ""),
    class_name: displayText(row?.class_name || row?.name, ""),
    level: Math.max(0, safeNumber(row?.level, 0)),
    subclass_id: displayText(row?.subclass_id, ""),
    subclass_name: displayText(row?.subclass_name || row?.subclass, ""),
    is_starting_class: Boolean(row?.is_starting_class || row?.starting_class),
  }));
  return {
    character_id: displayText(identity.character_id || identity.id || snapshot.profile_character_id, ""),
    name: displayText(snapshot.name || identity.name, ""),
    level: Math.max(1, safeNumber(snapshot.level ?? identity.level ?? compiled.progression?.total_level, 1)),
    race: displayText(snapshot.race || identity.race, ""),
    subrace: displayText(snapshot.subrace || identity.subrace, ""),
    class_name: displayText(snapshot.class_name || identity.class_name, ""),
    subclass: displayText(snapshot.subclass || identity.subclass, ""),
    class_progression: progression,
    abilities: cloneCombatProfileValue(snapshot.abilities || compiled.derived?.abilities, {}),
    hp_max: Math.max(1, safeNumber(snapshot.hp_max ?? compiled.derived?.hp_max, 1)),
    ac: Math.max(0, safeNumber(snapshot.ac ?? compiled.derived?.ac, 10)),
  };
}

// Отпечаток выбранного профиля LSS помогает обнаруживать пересечение снимков между героями.
function buildMasterProfileFingerprint(snapshot = {}) {
  return `lss-${hashMasterProfileValue(getMasterProfileIdentity(snapshot))}`;
}

function canAutoSyncMasterLssMember(member = {}, snapshot = {}) {
  if (!member || !snapshot) return false;
  const nextFingerprint = buildMasterProfileFingerprint(snapshot);
  const nextIdentity = getMasterProfileIdentity(snapshot);
  const currentUser = getCurrentUser?.() || {};
  const currentOwner = displayText(member.profile_owner_user_id, "");
  const userId = displayText(currentUser.id || currentUser.email, "");
  if (!member.profile_binding_id || !member.profile_fingerprint) return true;
  if (String(member.profile_fingerprint) === String(nextFingerprint)) return true;
  if (member.profile_character_id && nextIdentity.character_id && String(member.profile_character_id) === String(nextIdentity.character_id)) return true;
  const sameOwner = Boolean(userId && currentOwner && userId === currentOwner);
  const currentName = displayText(member.selected_character_name, "").trim().toLowerCase();
  const nextName = displayText(nextIdentity.name, "").trim().toLowerCase();
  return Boolean(sameOwner && currentName && nextName && currentName === nextName);
}

function stripMasterRuntimeScope(value = "") {
  return String(value || "").replace(/^member:[^:]+:(?:slot|resource):/, "");
}

function scopeMasterRuntimeId(memberId, kind, value, fallback = "runtime") {
  const safeMember = String(memberId || "unbound");
  const base = stripMasterRuntimeScope(displayText(value, fallback)) || fallback;
  return `member:${safeMember}:${kind}:${base}`;
}

function isolateMasterLssSnapshotForMember(snapshot = {}, memberId = "") {
  const isolated = cloneCombatProfileValue(snapshot, {});
  const safeMemberId = String(memberId || "unbound");
  const slotPoolMap = new Map();
  const resourcePoolMap = new Map();

  const scopeSlotPool = (value, fallback = "standard-spell-slots") => {
    const raw = stripMasterRuntimeScope(displayText(value, fallback)) || fallback;
    if (!slotPoolMap.has(raw)) slotPoolMap.set(raw, scopeMasterRuntimeId(safeMemberId, "slot", raw, fallback));
    return slotPoolMap.get(raw);
  };
  const scopeResourcePool = (value, fallback = "resource") => {
    const raw = stripMasterRuntimeScope(displayText(value, fallback)) || fallback;
    if (!resourcePoolMap.has(raw)) resourcePoolMap.set(raw, scopeMasterRuntimeId(safeMemberId, "resource", raw, fallback));
    return resourcePoolMap.get(raw);
  };

  const scopePools = (pools = []) => safeArray(pools).map((raw, index) => {
    const pool = cloneCombatProfileValue(raw, {});
    const oldId = displayText(pool.pool_id || pool.id, index ? `pool-${index + 1}` : "standard-spell-slots");
    const poolId = scopeSlotPool(oldId, oldId);
    pool.pool_id = poolId;
    pool.id = poolId;
    pool.owner_member_id = safeMemberId;
    pool.slots = normalizeMasterRuntimeSpellSlots(pool.slots).map((slot) => ({
      ...cloneCombatProfileValue(slot, {}),
      pool_id: poolId,
      owner_member_id: safeMemberId,
    }));
    return pool;
  });

  isolated.spell_slot_pools = scopePools(isolated.spell_slot_pools || isolated.spellcasting?.pools);
  if (!isolated.spellcasting || typeof isolated.spellcasting !== "object") isolated.spellcasting = {};
  isolated.spellcasting.pools = cloneCombatProfileValue(isolated.spell_slot_pools, []);

  if (isolated.pact_magic && typeof isolated.pact_magic === "object") {
    const pact = cloneCombatProfileValue(isolated.pact_magic, {});
    pact.pool_id = scopeSlotPool(pact.pool_id || "pact-magic", "pact-magic");
    pact.owner_member_id = safeMemberId;
    isolated.pact_magic = pact;
    isolated.spellcasting.pact_magic = cloneCombatProfileValue(pact, {});
  }

  const resources = safeArray(isolated.class_resources || isolated.combat_profile?.resources).map((raw, index) => {
    const resource = cloneCombatProfileValue(raw, {});
    const rawId = displayText(resource.id, `${resource.source_class_id || "shared"}:${resource.key || index + 1}`);
    const rawPool = displayText(resource.pool_id || resource.shared_pool || rawId, rawId);
    resource.id = scopeMasterRuntimeId(safeMemberId, "resource", rawId, `resource-${index + 1}`);
    resource.pool_id = scopeResourcePool(rawPool, rawPool);
    resource.owner_member_id = safeMemberId;
    return resource;
  });
  isolated.class_resources = resources;
  isolated.class_resources_by_class = groupMasterClassResources(resources);

  if (!isolated.combat_profile || typeof isolated.combat_profile !== "object") isolated.combat_profile = {};
  isolated.combat_profile.spell_slot_pools = cloneCombatProfileValue(isolated.spell_slot_pools, []);
  isolated.combat_profile.pact_magic = cloneCombatProfileValue(isolated.pact_magic, null);
  isolated.combat_profile.resources = cloneCombatProfileValue(resources, []);
  isolated.combat_profile.resources_by_class = cloneCombatProfileValue(isolated.class_resources_by_class, {});
  isolated.combat_profile.owner_member_id = safeMemberId;

  const fingerprint = buildMasterProfileFingerprint(isolated);
  const identity = getMasterProfileIdentity(isolated);
  const user = getCurrentUser?.() || {};
  isolated.profile_fingerprint = fingerprint;
  isolated.profile_character_id = identity.character_id || fingerprint;
  isolated.profile_binding_id = `member:${safeMemberId}:profile:${isolated.profile_character_id}`;
  isolated.profile_revision = displayText(isolated.lss_compiled?.generated_at || isolated.combat_profile?.resolved_at, fingerprint);
  isolated.profile_updated_at = new Date().toISOString();
  isolated.profile_owner_user_id = displayText(user?.id || user?.email, "");
  return isolated;
}

function getMasterPartyProfileDiagnostics(table = {}) {
  const members = safeArray(table?.members);
  const fingerprints = new Map();
  members.forEach((member) => {
    const fingerprint = displayText(member?.profile_fingerprint, "");
    if (!fingerprint) return;
    if (!fingerprints.has(fingerprint)) fingerprints.set(fingerprint, []);
    fingerprints.get(fingerprint).push(member);
  });
  const duplicateGroups = Array.from(fingerprints.entries())
    .filter(([, group]) => group.length > 1)
    .map(([fingerprint, group]) => ({
      fingerprint,
      member_ids: group.map((member) => String(member.id || "")),
      names: group.map((member) => displayText(member.selected_character_name || member.nickname, "Персонаж")),
    }));
  const unbound = members.filter((member) => !member?.profile_binding_id || !member?.profile_fingerprint);
  const blocked = members.filter((member) => member?.lss_readiness?.status === "blocked");
  return {
    member_count: members.length,
    isolated_count: members.length - unbound.length,
    unbound,
    blocked,
    duplicate_groups: duplicateGroups,
    ok: members.length > 0 && !unbound.length && !duplicateGroups.length,
  };
}

function renderMasterPartyProfileAudit(table = {}) {
  const audit = getMasterPartyProfileDiagnostics(table);
  const duplicateText = audit.duplicate_groups.map((group) => group.names.join(" = ")).join(" • ");
  return `
    <details class="master-runtime-drawer" ${audit.duplicate_groups.length || audit.blocked.length ? "open" : ""}>
      <summary>Проверка листов · ${escapeHtml(String(audit.isolated_count))}/${escapeHtml(String(audit.member_count))}</summary>
      <div class="master-runtime-selected-combat-breakdown">
        <p><span>${audit.ok ? "✓" : "!"} Отдельный лист для каждого героя</span><strong>${audit.ok ? "готово" : "нужна проверка"}</strong></p>
        ${audit.unbound.length ? `<small>Без листа: ${escapeHtml(audit.unbound.map((member) => displayText(member.selected_character_name || member.nickname, "Персонаж")).join(", "))}</small>` : `<small>У каждого героя свой лист и отдельные ресурсы.</small>`}
        ${audit.duplicate_groups.length ? `<small>Одинаковый профиль привязан нескольким участникам: ${escapeHtml(duplicateText)}.</small>` : ""}
        ${audit.blocked.length ? `<small>Заблокированные конструктором профили: ${escapeHtml(audit.blocked.map((member) => displayText(member.selected_character_name || member.nickname, "Персонаж")).join(", "))}.</small>` : ""}
      </div>
    </details>
  `;
}

function getLssAbilityMap(profile = {}) {
  const stats = profile.stats || profile.abilities || {};
  const aliases = {
    str: ["str", "strength", "сила"],
    dex: ["dex", "dexterity", "ловкость"],
    con: ["con", "constitution", "телосложение"],
    int: ["int", "intelligence", "интеллект"],
    wis: ["wis", "wisdom", "мудрость"],
    cha: ["cha", "charisma", "харизма"],
  };
  const out = {};
  Object.entries(aliases).forEach(([code, keys]) => {
    const source = keys.map((key) => stats[key]).find((item) => item !== undefined) || {};
    const score = Math.max(1, safeNumber(unwrapCombatProfileValue(source.score ?? source.value ?? source, 10), 10));
    const explicit = unwrapCombatProfileValue(source.modifier ?? source.mod ?? source.check, null);
    const modifier = explicit === null || explicit === "" ? Math.floor((score - 10) / 2) : safeNumber(explicit, Math.floor((score - 10) / 2));
    out[code] = { score, modifier };
  });
  return out;
}

function isMasterExternalSpellObjectId(value) {
  return /^[a-f\d]{24}$/i.test(String(value || "").trim());
}


function sanitizeMasterCombatSpellCollection(value = []) {
  const list = safeArray(value);
  const seen = new Set();
  return list.filter((spell) => {
    if (typeof spell === "string" || typeof spell === "number") {
      const raw = String(spell || "").trim();
      if (!raw || isMasterExternalSpellObjectId(raw)) return false;
      const key = normalizeMasterSpellLookup(raw);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }
    if (!spell || typeof spell !== "object") return false;
    const readable = displayText(
      spell.name || spell.ru_name || spell.title || spell.label || spell.en_name || spell.enName,
      ""
    ).trim();
    const id = displayText(spell.id || spell.spell_id || spell.external_id || spell.externalId, "").trim();
    if ((!readable || isMasterExternalSpellObjectId(readable)) && (!id || isMasterExternalSpellObjectId(id))) return false;
    if (!readable || isMasterExternalSpellObjectId(readable)) return false;
    const key = `${normalizeMasterSpellLookup(readable)}|${safeNumber(spell.level ?? spell.circle ?? spell.spell_level, 0)}`;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeMasterRuntimeSpellSlots(value = []) {
  const byLevel = new Map();
  safeArray(value).forEach((slot) => {
    const source = slot && typeof slot === "object" ? slot : {};
    const level = Math.max(0, safeNumber(source.level ?? source.circle ?? source.spell_level, 0));
    if (level <= 0) return;
    const total = Math.max(0, safeNumber(source.total ?? source.max ?? source.value, 0));
    let used = source.used ?? source.spent ?? source.filled;
    if ((used === undefined || used === null || used === "") && source.remaining !== undefined) {
      used = Math.max(0, total - safeNumber(source.remaining, total));
    }
    used = Math.max(0, Math.min(total || Number.MAX_SAFE_INTEGER, safeNumber(used, 0)));
    const normalized = {
      ...cloneCombatProfileValue(source, {}),
      level,
      total,
      used,
      remaining: Math.max(0, total - used),
    };
    const previous = byLevel.get(level);
    if (!previous || normalized.total >= previous.total) byLevel.set(level, normalized);
  });
  return Array.from(byLevel.values()).sort((a, b) => a.level - b.level);
}

function syncMasterSpellSlotsIntoSheet(entry = {}) {
  const slots = normalizeMasterRuntimeSpellSlots(entry.spell_slots);
  entry.spell_slots = slots;
  const sheet = entry.sheet && typeof entry.sheet === "object" ? entry.sheet : null;
  if (!sheet) return;
  if (!sheet.spells || typeof sheet.spells !== "object" || Array.isArray(sheet.spells)) sheet.spells = {};
  slots.forEach((slot) => {
    const key = `slots-${slot.level}`;
    const old = sheet.spells[key] && typeof sheet.spells[key] === "object" ? sheet.spells[key] : {};
    sheet.spells[key] = {
      ...old,
      value: slot.total,
      filled: slot.used,
      remaining: slot.remaining,
    };
  });
}

function normalizeMasterRuntimeSpellSlotPools(entry = {}) {
  const explicitPools = safeArray(entry.spell_slot_pools || entry.spellcasting?.pools);
  const pools = explicitPools.map((raw, index) => {
    const source = raw && typeof raw === "object" ? raw : {};
    const poolType = displayText(source.pool_type || source.type, index === 0 ? "standard" : "pact").toLowerCase();
    const poolId = displayText(source.pool_id || source.id, poolType === "pact" ? "pact-magic" : "standard-spell-slots");
    return {
      ...cloneCombatProfileValue(source, {}),
      pool_id: poolId,
      pool_type: poolType,
      label: displayText(source.label || source.name, poolType === "pact" ? "Магия договора" : "Ячейки заклинаний"),
      class_id: displayText(source.class_id || source.source_class_id, ""),
      restore: displayText(source.restore, poolType === "pact" ? "short_rest" : "long_rest"),
      slots: normalizeMasterRuntimeSpellSlots(source.slots).map((slot) => ({
        ...slot,
        pool_id: poolId,
        pool_type: poolType,
      })),
    };
  }).filter((pool) => pool.slots.length);

  if (pools.length) return pools;

  const legacy = normalizeMasterRuntimeSpellSlots(entry.spell_slots);
  const pact = entry.pact_magic && typeof entry.pact_magic === "object" ? entry.pact_magic : null;
  const fallback = [];
  const standard = legacy.filter((slot) => slot.pool_type !== "pact" && !slot.pact);
  if (standard.length) {
    fallback.push({
      pool_id: "standard-spell-slots",
      pool_type: "standard",
      label: "Ячейки заклинаний",
      restore: "long_rest",
      slots: standard.map((slot) => ({ ...slot, pool_id: "standard-spell-slots", pool_type: "standard" })),
    });
  }
  if (pact && safeNumber(pact.total, 0) > 0) {
    const level = Math.max(1, safeNumber(pact.slot_level ?? pact.level, 1));
    const total = Math.max(0, safeNumber(pact.total, 0));
    const used = Math.max(0, Math.min(total, safeNumber(pact.used, total - safeNumber(pact.remaining, total))));
    fallback.push({
      pool_id: displayText(pact.pool_id, "pact-magic"),
      pool_type: "pact",
      label: "Магия договора",
      class_id: displayText(pact.class_id, "warlock"),
      restore: "short_rest",
      slots: [{
        level,
        total,
        used,
        remaining: Math.max(0, total - used),
        pool_id: displayText(pact.pool_id, "pact-magic"),
        pool_type: "pact",
      }],
    });
  }
  if (!fallback.length && legacy.length) {
    const poolType = legacy.every((slot) => slot.pool_type === "pact" || slot.pact) ? "pact" : "standard";
    const poolId = poolType === "pact" ? "pact-magic" : "standard-spell-slots";
    fallback.push({
      pool_id: poolId,
      pool_type: poolType,
      label: poolType === "pact" ? "Магия договора" : "Ячейки заклинаний",
      restore: poolType === "pact" ? "short_rest" : "long_rest",
      slots: legacy.map((slot) => ({ ...slot, pool_id: poolId, pool_type: poolType })),
    });
  }
  return fallback;
}

function inspectMasterCombatSpellSlot(entry = {}, levelValue = 0, amountValue = 1, payload = {}) {
  const level = Math.max(0, safeNumber(levelValue, 0));
  const amount = Math.max(1, safeNumber(amountValue, 1));
  if (level <= 0) {
    return { ok: true, tracked: true, level: 0, total: 0, used: 0, remaining: null, cantrip: true, amount };
  }

  const pools = normalizeMasterRuntimeSpellSlotPools(entry);
  if (!pools.length) {
    return {
      ok: true,
      tracked: false,
      untracked: true,
      level,
      amount,
      total: null,
      used: null,
      remaining: null,
      pool_id: displayText(payload.spell_slot_pool_id, ""),
      pool_type: displayText(payload.spell_slot_pool_type, ""),
      pool_label: displayText(payload.spell_slot_pool_label, "Ячейки не отслеживаются"),
    };
  }

  const requestedId = displayText(payload.spell_slot_pool_id, "").trim().toLowerCase();
  const requestedType = displayText(payload.spell_slot_pool_type, "").trim().toLowerCase();
  let candidatePools = pools;
  if (requestedId) candidatePools = pools.filter((pool) => String(pool.pool_id || "").toLowerCase() === requestedId);
  if (!candidatePools.length && requestedType) candidatePools = pools.filter((pool) => String(pool.pool_type || "").toLowerCase() === requestedType);
  if (!candidatePools.length && requestedId) {
    return {
      ok: false,
      tracked: true,
      reason: "spell_slot_pool_not_found",
      level,
      amount,
      pool_id: requestedId,
      pool_type: requestedType,
      pool_label: displayText(payload.spell_slot_pool_label, requestedId),
      total: 0,
      used: 0,
      remaining: 0,
    };
  }

  if (!requestedId && !requestedType) {
    candidatePools = [...candidatePools].sort((a, b) => {
      const aStandard = a.pool_type === "standard" ? 0 : 1;
      const bStandard = b.pool_type === "standard" ? 0 : 1;
      return aStandard - bStandard;
    });
  }

  for (const pool of candidatePools) {
    const slot = safeArray(pool.slots).find((item) => safeNumber(item.level, 0) === level);
    if (!slot) continue;
    return {
      ok: safeNumber(slot.remaining, 0) >= amount,
      tracked: true,
      reason: safeNumber(slot.remaining, 0) >= amount ? "" : "spell_slot_unavailable",
      level,
      amount,
      total: safeNumber(slot.total, 0),
      used: safeNumber(slot.used, 0),
      remaining: safeNumber(slot.remaining, 0),
      pool_id: pool.pool_id,
      pool_type: pool.pool_type,
      pool_label: pool.label,
      restore: pool.restore,
      class_id: pool.class_id || "",
    };
  }

  const selected = candidatePools[0] || pools[0];
  return {
    ok: false,
    tracked: true,
    reason: "spell_slot_level_missing",
    level,
    amount,
    total: 0,
    used: 0,
    remaining: 0,
    pool_id: selected?.pool_id || requestedId,
    pool_type: selected?.pool_type || requestedType,
    pool_label: selected?.label || displayText(payload.spell_slot_pool_label, "Ячейки заклинаний"),
  };
}

function syncMasterSpellSlotPoolMirrors(entry = {}, pools = []) {
  const normalizedPools = safeArray(pools).map((pool) => ({
    ...cloneCombatProfileValue(pool, {}),
    slots: normalizeMasterRuntimeSpellSlots(pool?.slots).map((slot) => ({
      ...slot,
      pool_id: displayText(pool?.pool_id, slot.pool_id || ""),
      pool_type: displayText(pool?.pool_type, slot.pool_type || ""),
    })),
  }));
  entry.spell_slot_pools = normalizedPools;

  const standardPool = normalizedPools.find((pool) => pool.pool_type === "standard");
  const pactPool = normalizedPools.find((pool) => pool.pool_type === "pact");
  if (standardPool) {
    entry.spell_slots = normalizeMasterRuntimeSpellSlots(standardPool.slots);
    syncMasterSpellSlotsIntoSheet(entry);
  } else if (normalizedPools.length === 1 && pactPool) {
    // Для чистого колдуна сохраняем legacy-зеркало, но источником истины остаётся pool.
    entry.spell_slots = normalizeMasterRuntimeSpellSlots(pactPool.slots.map((slot) => ({ ...slot, pact: true })));
  }

  if (pactPool) {
    const slot = safeArray(pactPool.slots)[0] || {};
    entry.pact_magic = {
      ...(entry.pact_magic && typeof entry.pact_magic === "object" ? entry.pact_magic : {}),
      pool_id: pactPool.pool_id,
      pool_type: "pact",
      class_id: pactPool.class_id || entry.pact_magic?.class_id || "warlock",
      slot_level: safeNumber(slot.level, 1),
      level: safeNumber(slot.level, 1),
      total: safeNumber(slot.total, 0),
      used: safeNumber(slot.used, 0),
      remaining: safeNumber(slot.remaining, 0),
      restore: displayText(pactPool.restore, "short_rest"),
    };
  }

  if (!entry.spellcasting || typeof entry.spellcasting !== "object") entry.spellcasting = {};
  entry.spellcasting.pools = cloneCombatProfileValue(normalizedPools, []);
  entry.spellcasting.standard_slots = standardPool ? cloneCombatProfileValue(standardPool.slots, []) : [];
  entry.spellcasting.pact_magic = pactPool ? cloneCombatProfileValue(entry.pact_magic, null) : null;

  if (entry.combat_profile && typeof entry.combat_profile === "object") {
    entry.combat_profile.spell_slot_pools = cloneCombatProfileValue(normalizedPools, []);
    entry.combat_profile.spell_slots = cloneCombatProfileValue(entry.spell_slots, []);
    entry.combat_profile.pact_magic = cloneCombatProfileValue(entry.pact_magic, null);
  }
}

function spendMasterCombatSpellSlot(entry = {}, levelValue = 0, amountValue = 1, payload = {}) {
  const quote = inspectMasterCombatSpellSlot(entry, levelValue, amountValue, payload);
  if (!quote.ok || quote.cantrip || quote.untracked) return quote;

  const pools = normalizeMasterRuntimeSpellSlotPools(entry);
  const pool = pools.find((item) => String(item.pool_id || "") === String(quote.pool_id || ""));
  const slot = safeArray(pool?.slots).find((item) => safeNumber(item.level, 0) === safeNumber(quote.level, 0));
  if (!pool || !slot || safeNumber(slot.remaining, 0) < safeNumber(quote.amount, 1)) {
    return { ...quote, ok: false, reason: "spell_slot_changed_before_commit" };
  }

  slot.used = Math.min(safeNumber(slot.total, 0), safeNumber(slot.used, 0) + safeNumber(quote.amount, 1));
  slot.remaining = Math.max(0, safeNumber(slot.total, 0) - slot.used);
  syncMasterSpellSlotPoolMirrors(entry, pools);
  return {
    ...quote,
    ok: true,
    total: slot.total,
    used: slot.used,
    remaining: slot.remaining,
  };
}

function normalizeMasterRuntimeClassResources(entry = {}) {
  return safeArray(entry.class_resources || entry.combat_profile?.resources).map((raw, index) => {
    const source = raw && typeof raw === "object" ? raw : {};
    const totalNumber = Number(source.total);
    const total = Number.isFinite(totalNumber) ? Math.max(0, totalNumber) : null;
    const currentNumber = Number(source.current);
    const current = total === null ? null : Math.max(0, Math.min(total, Number.isFinite(currentNumber) ? currentNumber : total));
    return {
      ...cloneCombatProfileValue(source, {}),
      id: displayText(source.id || source.pool_id, `class-resource-${index + 1}`),
      key: displayText(source.key, `resource-${index + 1}`),
      label: displayText(source.label || source.name, `Ресурс ${index + 1}`),
      pool_id: displayText(source.pool_id || source.shared_pool || source.id, `class-resource-${index + 1}`),
      source_class_id: displayText(source.source_class_id || source.class_id, ""),
      source_class_name: displayText(source.source_class_name || source.class_name, ""),
      total,
      current,
      used: total === null ? null : Math.max(0, total - current),
      formula: displayText(source.formula, ""),
      restore: displayText(source.restore, "long_rest"),
    };
  });
}

function inspectMasterClassResourceCost(entry = {}, payload = {}) {
  const resourceId = displayText(payload.class_resource_id, "").trim();
  const resourceKey = displayText(payload.class_resource_key, "").trim();
  const cost = Math.max(0, safeNumber(payload.class_resource_cost, 0));
  if (!resourceId && !resourceKey && cost <= 0) return { ok: true, tracked: false, cost: 0 };
  if (cost <= 0) return { ok: true, tracked: false, cost: 0, resource_id: resourceId, resource_key: resourceKey };

  const resources = normalizeMasterRuntimeClassResources(entry);
  const loweredId = resourceId.toLowerCase();
  const loweredKey = resourceKey.toLowerCase();
  const resource = resources.find((item) => {
    const ids = [item.id, item.pool_id].map((value) => String(value || "").toLowerCase());
    return (loweredId && ids.includes(loweredId)) || (loweredKey && String(item.key || "").toLowerCase() === loweredKey);
  });
  if (!resource) {
    return {
      ok: false,
      tracked: true,
      reason: "class_resource_not_found",
      resource_id: resourceId,
      resource_key: resourceKey,
      label: displayText(payload.class_resource_label, resourceId || resourceKey || "Классовый ресурс"),
      cost,
      total: 0,
      current: 0,
      remaining: 0,
    };
  }
  if (resource.total === null || resource.current === null) {
    return {
      ok: true,
      tracked: false,
      untracked: true,
      reason: "class_resource_untracked",
      resource_id: resource.id,
      resource_key: resource.key,
      pool_id: resource.pool_id,
      label: resource.label,
      cost,
      total: null,
      current: null,
      remaining: null,
      source_class_id: resource.source_class_id,
    };
  }
  return {
    ok: resource.current >= cost,
    tracked: true,
    reason: resource.current >= cost ? "" : "class_resource_unavailable",
    resource_id: resource.id,
    resource_key: resource.key,
    pool_id: resource.pool_id,
    label: resource.label,
    cost,
    total: resource.total,
    current: resource.current,
    remaining: resource.current,
    source_class_id: resource.source_class_id,
  };
}

function syncMasterClassResourceMirrors(entry = {}, resources = []) {
  const normalized = normalizeMasterRuntimeClassResources({ class_resources: resources });
  entry.class_resources = normalized;
  entry.class_resources_by_class = groupMasterClassResources(normalized);
  if (!entry.combat_profile || typeof entry.combat_profile !== "object") entry.combat_profile = {};
  entry.combat_profile.resources = cloneCombatProfileValue(normalized, []);
  entry.combat_profile.resources_by_class = cloneCombatProfileValue(entry.class_resources_by_class, {});
}

function spendMasterClassResourceCost(entry = {}, payload = {}) {
  const quote = inspectMasterClassResourceCost(entry, payload);
  if (!quote.ok || !quote.tracked || quote.cost <= 0) return quote;

  const resources = normalizeMasterRuntimeClassResources(entry);
  const selected = resources.find((item) => String(item.id || "") === String(quote.resource_id || "") || String(item.pool_id || "") === String(quote.pool_id || ""));
  if (!selected || selected.current === null || selected.current < quote.cost) {
    return { ...quote, ok: false, reason: "class_resource_changed_before_commit" };
  }

  const nextCurrent = Math.max(0, selected.current - quote.cost);
  resources.forEach((resource) => {
    const samePool = quote.pool_id && String(resource.pool_id || "") === String(quote.pool_id);
    const sameId = String(resource.id || "") === String(quote.resource_id || "");
    if (!samePool && !sameId) return;
    if (resource.total === null) return;
    resource.current = Math.max(0, Math.min(resource.total, nextCurrent));
    resource.used = Math.max(0, resource.total - resource.current);
  });
  syncMasterClassResourceMirrors(entry, resources);
  return {
    ...quote,
    ok: true,
    current_before: quote.current,
    current: nextCurrent,
    remaining: nextCurrent,
    used: quote.cost,
  };
}

function createMasterCombatCostSnapshot(entry = {}) {
  return {
    turn_resources: cloneCombatProfileValue(entry.turn_resources, {}),
    spell_slots: cloneCombatProfileValue(entry.spell_slots, []),
    spell_slot_pools: cloneCombatProfileValue(entry.spell_slot_pools, []),
    pact_magic: cloneCombatProfileValue(entry.pact_magic, null),
    spellcasting: cloneCombatProfileValue(entry.spellcasting, {}),
    class_resources: cloneCombatProfileValue(entry.class_resources, []),
    class_resources_by_class: cloneCombatProfileValue(entry.class_resources_by_class, {}),
    combat_profile: cloneCombatProfileValue(entry.combat_profile, {}),
    sheet: cloneCombatProfileValue(entry.sheet, {}),
  };
}

function restoreMasterCombatCostSnapshot(entry = {}, snapshot = {}) {
  entry.turn_resources = cloneCombatProfileValue(snapshot.turn_resources, {});
  entry.spell_slots = cloneCombatProfileValue(snapshot.spell_slots, []);
  entry.spell_slot_pools = cloneCombatProfileValue(snapshot.spell_slot_pools, []);
  entry.pact_magic = cloneCombatProfileValue(snapshot.pact_magic, null);
  entry.spellcasting = cloneCombatProfileValue(snapshot.spellcasting, {});
  entry.class_resources = cloneCombatProfileValue(snapshot.class_resources, []);
  entry.class_resources_by_class = cloneCombatProfileValue(snapshot.class_resources_by_class, {});
  entry.combat_profile = cloneCombatProfileValue(snapshot.combat_profile, {});
  entry.sheet = cloneCombatProfileValue(snapshot.sheet, {});
}

function findMasterCombatSpellDefinition(entry = {}, payload = {}) {
  const requestedId = displayText(payload.spell_id, "").trim();
  const requestedName = normalizeMasterSpellLookup(payload.spell_name || payload.reason || "");
  const candidates = sanitizeMasterCombatSpellCollection([
    ...safeArray(entry.spells),
    ...safeArray(entry.combat_profile?.spells),
    ...safeArray(entry.sheet?.spellCards),
    ...safeArray(entry.sheet?.spellsMeta?.cards),
    ...safeArray(entry.snapshot?.spells),
  ]);
  return candidates.find((spell) => {
    const source = spell && typeof spell === "object" ? spell : { name: spell };
    const id = displayText(source.id || source.spell_id || source.catalog_id || source.external_id, "").trim();
    const name = normalizeMasterSpellLookup(source.name || source.ru_name || source.title || source.label || "");
    return (requestedId && id === requestedId) || (requestedName && name === requestedName);
  }) || null;
}

function parseMasterEffectDurationRounds(value, fallback = 1) {
  const text = displayText(value, "").toLowerCase();
  const numeric = text.match(/(\d+)\s*(?:раунд(?:а|ов)?|rounds?)/i);
  if (numeric) return Math.max(1, safeNumber(numeric[1], fallback));
  if (/мину|minute/.test(text)) return 10;
  if (/час|hour/.test(text)) return 600;
  if (/до (?:начала|конца) следующего хода|until the (?:start|end) of.*next turn/.test(text)) return 1;
  if (/до конца хода|until the end of.*turn/.test(text)) return 1;
  return Math.max(1, safeNumber(fallback, 1));
}

function isMasterHarmfulEffectText(value) {
  return /(ослеп|оглуш|парализ|скован|замед|испуган|очарован|отрав|горен|кровотеч|прокля|помех|debuff|stun|blind|paraly|restrain|slow|fright|charm|poison|burn|curse)/i.test(displayText(value, ""));
}

function getMasterConcentrationEffectIds(concentration = null) {
  const ids = [
    ...safeArray(concentration?.effect_ids),
    concentration?.effect_id,
  ].map((value) => String(value || "").trim()).filter(Boolean);
  return Array.from(new Set(ids));
}

function appendMasterConcentrationEffect(source = {}, effect = {}, castId = "") {
  if (!source?.entry_id || !effect?.id) return;
  const current = source.concentration && typeof source.concentration === "object" ? source.concentration : {};
  const effectIds = Array.from(new Set([...getMasterConcentrationEffectIds(current), String(effect.id)]));
  const targetIds = Array.from(new Set([
    ...safeArray(current.target_entry_ids).map((value) => String(value || "")).filter(Boolean),
    String(effect.target_entry_id || ""),
  ].filter(Boolean)));
  source.concentration = {
    ...current,
    effect_id: effectIds[0] || effect.id,
    effect_ids: effectIds,
    spell_id: effect.spell_id || current.spell_id || "",
    spell_name: effect.name || current.spell_name || "Заклинание",
    target_entry_id: targetIds[0] || effect.target_entry_id || null,
    target_entry_ids: targetIds,
    cast_id: castId || current.cast_id || effect.cast_id || "",
    started_round: effect.created_round || current.started_round || 1,
  };
}

function removeMasterConcentration(table, sourceEntryId, reason = "") {
  const sourceId = String(sourceEntryId || "");
  if (!sourceId) return [];
  const removed = [];
  safeArray(table?.combat?.entries).forEach((entry) => {
    ["buffs", "debuffs"].forEach((field) => {
      entry[field] = safeArray(entry[field]).filter((effect) => {
        const match = Boolean(effect?.concentration) && String(effect?.source_entry_id || "") === sourceId;
        if (match) removed.push(effect);
        return !match;
      });
    });
  });
  const source = safeArray(table?.combat?.entries).find((entry) => String(entry.entry_id || "") === sourceId);
  if (source) source.concentration = null;
  if (removed.length && reason) {
    emitMasterEvent({
      type: "effect",
      title: "Концентрация завершена",
      description: reason,
      entry_id: sourceId,
      combat_type: "effect",
      scope: "public",
    });
  }
  return removed;
}

function applyMasterCombatEffect(table, source = {}, target = {}, payload = {}, spell = null) {
  if (!target?.entry_id) return null;
  const name = displayText(payload.effect_name || payload.spell_name || spell?.name || payload.reason, "Эффект");
  const description = displayText(payload.spell_effect || spell?.effect || spell?.description || payload.description, "");
  const durationText = displayText(payload.spell_duration || spell?.duration || payload.duration, "1 раунд");
  const concentration = Boolean(payload.spell_concentration ?? spell?.concentration);
  const castLevel = Math.max(0, safeNumber(payload.spell_cast_level ?? payload.spell_level ?? spell?.level, 0));
  const castId = displayText(payload.action_id || payload.cast_id || payload.concentration_cast_id, "");
  const effect = {
    id: makeId("effect"),
    cast_id: castId,
    name,
    description,
    source_entry_id: source.entry_id || null,
    source_name: source.name || "",
    target_entry_id: target.entry_id,
    spell_id: displayText(payload.spell_id || spell?.id || spell?.spell_id, ""),
    spell_level: castLevel,
    concentration,
    duration: durationText,
    duration_type: "rounds",
    duration_value: parseMasterEffectDurationRounds(durationText, 1),
    remaining_rounds: parseMasterEffectDurationRounds(durationText, 1),
    tick_on: "target_turn_end",
    created_round: Math.max(1, safeNumber(table?.combat?.round, 1)),
    visibility: payload.scope || "public",
  };
  const harmful = isMasterHarmfulEffectText(`${name} ${description}`) || (source.entity_kind !== target.entity_kind && payload.spell_mode === "save");
  const field = harmful ? "debuffs" : "buffs";

  if (concentration && source?.entry_id && !payload.skip_concentration_reset) {
    removeMasterConcentration(table, source.entry_id, "Новое концентрационное заклинание заменило предыдущее.");
  }

  target[field] = [effect, ...safeArray(target[field]).filter((item) => String(item?.id || "") !== effect.id)].slice(0, 40);
  if (concentration && source?.entry_id) appendMasterConcentrationEffect(source, effect, castId);
  return effect;
}

function tickMasterCombatEffectsForEntry(table, entry = null) {
  if (!entry) return [];
  const expired = [];
  ["buffs", "debuffs"].forEach((field) => {
    entry[field] = safeArray(entry[field]).filter((effect) => {
      if (!effect || typeof effect !== "object") return true;
      const tickOn = displayText(effect.tick_on, "target_turn_end");
      if (!["end_turn", "target_turn_end"].includes(tickOn)) return true;
      const remaining = safeNumber(effect.remaining_rounds, 0);
      if (remaining <= 0) return true;
      effect.remaining_rounds = remaining - 1;
      if (effect.remaining_rounds > 0) return true;
      expired.push(effect);
      return false;
    });
  });

  expired.forEach((effect) => {
    if (!effect?.concentration || !effect?.source_entry_id) return;
    const source = safeArray(table?.combat?.entries).find((item) => String(item.entry_id || "") === String(effect.source_entry_id || ""));
    if (!source) return;
    const remainingIds = getMasterConcentrationEffectIds(source.concentration).filter((id) => id !== String(effect.id || ""));
    if (!remainingIds.length) {
      source.concentration = null;
      return;
    }
    source.concentration = {
      ...source.concentration,
      effect_id: remainingIds[0],
      effect_ids: remainingIds,
      target_entry_ids: safeArray(source.concentration?.target_entry_ids).filter((id) => String(id || "") !== String(effect.target_entry_id || "")),
    };
  });

  if (expired.length) {
    emitMasterEvent({
      type: "effect",
      title: "Эффекты завершены",
      description: `${entry.name || "Участник"}: ${expired.map((item) => item.name || "эффект").join(", ")}`,
      entry_id: entry.entry_id || "",
      combat_type: "effect",
      scope: "public",
    });
  }
  return expired;
}

function shouldApplyMasterSpellEffectToResult(result = {}, payload = {}) {
  if (result.affected === false) return false;
  const mode = displayText(payload.spell_mode, "effect").toLowerCase();
  if (mode === "attack" && result.hit === false) return false;
  // Для заклинаний со спасброском состояние по умолчанию накладывается только
  // при провале. Урон «половина при успехе» остаётся уроном, но не дебаффом.
  if (mode === "save" && result.save_success === true) return false;
  return true;
}

function collectMasterSpellEffectTargets(table, payload = {}, fallbackTarget = {}) {
  const entries = safeArray(table?.combat?.entries);
  const resultTargets = safeArray(payload.target_results).length
    ? safeArray(payload.target_results)
    : safeArray(payload.multi_targets);
  const collected = [];

  resultTargets.forEach((result) => {
    if (!shouldApplyMasterSpellEffectToResult(result, payload)) return;
    const id = result?.target_entry_id || result?.entry_id;
    const entry = entries.find((item) => String(item.entry_id || "") === String(id || ""));
    if (entry) collected.push(entry);
  });

  if (!resultTargets.length && fallbackTarget?.entry_id && shouldApplyMasterSpellEffectToResult(payload, payload)) collected.push(fallbackTarget);
  const seen = new Set();
  return collected.filter((entry) => {
    const id = String(entry.entry_id || "");
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function prepareMasterSpellRuntimeState(table, payload = {}, current = {}, target = {}) {
  const isSpell = displayText(payload.action_type || payload.event_type, "").toLowerCase() === "spell" || Boolean(payload.spell_name || payload.spell_id);
  if (!isSpell || !current?.entry_id) return { is_spell: false, ok: true };

  const spell = findMasterCombatSpellDefinition(current, payload);
  const baseLevel = Math.max(0, safeNumber(payload.spell_level ?? spell?.level, 0));
  const castLevel = Math.max(baseLevel, safeNumber(payload.spell_cast_level ?? baseLevel, baseLevel));
  const slot = inspectMasterCombatSpellSlot(current, castLevel, 1, payload);
  const concentration = Boolean(payload.spell_concentration ?? spell?.concentration);
  const mode = displayText(payload.spell_mode || spell?.mode, "effect").toLowerCase();
  const effectText = displayText(payload.spell_effect || spell?.effect || spell?.description, "");

  if (!slot.ok) {
    return {
      is_spell: true,
      ok: false,
      reason: slot.reason || "spell_slot_unavailable",
      spell,
      slot,
      effects: [],
      effect: null,
      concentration,
      mode,
      base_level: baseLevel,
      cast_level: castLevel,
    };
  }

  const targets = collectMasterSpellEffectTargets(table, payload, target);
  const shouldAttachEffect = targets.length > 0 && (concentration || mode === "effect" || Boolean(effectText && !payload.damage_dice));
  return {
    is_spell: true,
    ok: true,
    spell,
    slot,
    targets,
    should_attach_effect: shouldAttachEffect,
    effect_text: effectText,
    concentration,
    mode,
    base_level: baseLevel,
    cast_level: castLevel,
    cast_id: displayText(payload.action_id || payload.cast_id, makeId("cast")),
  };
}

function commitMasterSpellRuntimeState(table, payload = {}, current = {}, plan = {}) {
  if (!plan?.is_spell) return { is_spell: false, ok: true };
  const slot = spendMasterCombatSpellSlot(current, plan.cast_level, 1, payload);
  if (!slot.ok) return { ...plan, ok: false, reason: slot.reason || "spell_slot_unavailable", slot, effects: [], effect: null };

  const effects = [];
  if (plan.should_attach_effect && plan.concentration) {
    removeMasterConcentration(table, current.entry_id, "Новое концентрационное заклинание заменило предыдущее.");
  }
  if (plan.should_attach_effect) {
    safeArray(plan.targets).forEach((effectTarget) => {
      const effect = applyMasterCombatEffect(table, current, effectTarget, {
        ...payload,
        action_id: plan.cast_id,
        spell_cast_level: plan.cast_level,
        spell_concentration: plan.concentration,
        skip_concentration_reset: true,
      }, plan.spell);
      if (effect) effects.push(effect);
    });
  }
  return {
    ...plan,
    ok: true,
    slot,
    effect: effects[0] || null,
    effects,
  };
}

function normalizeMasterSpellLookup(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»„“”\"'`]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getLssSpellSlotsSnapshot(profile = {}, raw = {}) {
  const collected = new Map();
  const pushSlot = (levelValue, source = {}) => {
    const level = Math.max(0, safeNumber(levelValue ?? source.level ?? source.circle ?? source.spell_level, 0));
    if (!Number.isFinite(level) || level <= 0) return;
    const total = Math.max(0, safeNumber(unwrapCombatProfileValue(source.total ?? source.max ?? source.value, 0), 0));
    let used = source.used ?? source.spent ?? source.filled;
    if ((used === undefined || used === null || used === "") && source.remaining !== undefined) {
      used = Math.max(0, total - safeNumber(source.remaining, total));
    }
    used = Math.max(0, Math.min(total || Number.MAX_SAFE_INTEGER, safeNumber(unwrapCombatProfileValue(used, 0), 0)));
    const previous = collected.get(level);
    const normalized = { level, total, used, remaining: Math.max(0, total - used) };
    if (!previous || normalized.total > previous.total || (normalized.total === previous.total && normalized.used < previous.used)) {
      collected.set(level, normalized);
    }
  };

  const readSlotObject = (root) => {
    if (!root || typeof root !== "object") return;
    if (Array.isArray(root)) {
      root.forEach((slot) => pushSlot(slot?.level ?? slot?.circle ?? slot?.spell_level, slot || {}));
      return;
    }
    Object.entries(root).forEach(([key, value]) => {
      const match = String(key).match(/(?:slots?|spell)[-_]?(\d+)/i);
      if (match) pushSlot(Number(match[1]), value && typeof value === "object" ? value : { value });
    });
  };

  [
    profile?.spell_slots,
    profile?.spellSlots,
    profile?.spells,
    profile?.spellsMeta?.slots,
    raw?.spell_slots,
    raw?.spellSlots,
    raw?.spells,
    profile?.__lssRoot?.data?.spells,
    profile?.__lssRoot?.spells,
  ].forEach(readSlotObject);

  return Array.from(collected.values()).sort((a, b) => a.level - b.level);
}

function normalizeLssCombatSpell(spell, index = 0, preparedIds = new Set()) {
  if (typeof spell === "string" || typeof spell === "number") {
    const text = String(spell).trim();
    if (!text || isMasterExternalSpellObjectId(text)) return null;
    return {
      id: `lss-text-${index}-${normalizeMasterSpellLookup(text).replace(/\s+/g, "-")}`,
      name: text,
      level: 0,
      prepared: preparedIds.has(text),
      source_kind: "lss_text",
      bridge_confidence: "text-only",
    };
  }

  const source = spell && typeof spell === "object" ? spell : {};
  const rawName = source.name || source.ru_name || source.title || source.label || source.en_name || source.enName;
  const name = displayText(rawName, "").trim();
  if (!name || isMasterExternalSpellObjectId(name)) return null;

  const id = String(
    source.catalog_id || source.catalogId || source.id || source.spell_id || source.slug || source.key ||
    source.external_id || source.externalId || `lss-spell-${index}`
  );
  const externalId = String(source.external_id || source.externalId || "");
  const catalogId = String(source.catalog_id || source.catalogId || source.spell_id || source.id || "");
  const preparedKeys = [id, externalId, catalogId, name, normalizeMasterSpellLookup(name)].filter(Boolean);
  const isPrepared = source.prepared === undefined
    ? preparedKeys.some((key) => preparedIds.has(String(key)) || preparedIds.has(normalizeMasterSpellLookup(key)))
    : Boolean(source.prepared);

  const castingTime = displayText(source.casting_time || source.time || source.cast_time || source.activation || source.action_type, "");
  const actionType = displayText(source.action_type || source.activation || source.resource || castingTime, "action");
  const description = displayText(source.description || source.text || source.desc || source.effect || source.notes, "");
  const damage = displayText(source.damage || source.damage_dice || source.dice || source.formula, "");
  const damageType = displayText(source.damage_type || source.damageType || source.type_damage, "");
  const save = displayText(source.save || source.saving_throw || source.save_ability || source.saveAbility, "");
  const modeRaw = displayText(source.mode || source.spell_mode || source.mechanic, "").toLowerCase();
  const attack = Boolean(source.attack || source.spell_attack || source.requires_attack_roll || /attack|атака/.test(modeRaw));

  return {
    id,
    catalog_id: catalogId,
    external_id: externalId,
    name,
    level: Math.max(0, safeNumber(source.level ?? source.circle ?? source.spell_level, 0)),
    school: displayText(source.school || source.school_name, ""),
    casting_time: castingTime,
    action_type: actionType,
    range: displayText(source.range || source.distance, ""),
    duration: displayText(source.duration, ""),
    components: displayText(source.components, ""),
    description,
    effect: displayText(source.effect || description, ""),
    damage,
    damage_dice: displayText(source.damage_dice || source.damage || source.dice || source.formula, ""),
    damage_type: damageType,
    save,
    save_dc: safeNumber(source.save_dc ?? source.dc, 0),
    attack_bonus: safeNumber(source.attack_bonus ?? source.spell_attack_bonus, 0),
    attack,
    mode: modeRaw || (attack ? "attack" : save ? "save" : "effect"),
    concentration: Boolean(source.concentration),
    ritual: Boolean(source.ritual),
    prepared: isPrepared,
    classes: safeArray(source.classes || source.class_list || source.classList),
    source_kind: displayText(source.source_kind || source.source_type || source.source, "lss"),
    source_name: displayText(source.source_name || source.source, ""),
    source_url: displayText(source.source_url || source.url, ""),
    bridge_confidence: displayText(source.bridge_confidence, ""),
    raw: cloneCombatProfileValue(source, {}),
  };
}

function getLssSpellsSnapshot(profile = {}, raw = {}) {
  const preparedRaw = [
    profile?.spellsMeta?.prepared,
    profile?.spells?.prepared,
    profile?.preparedSpellIds,
    raw?.spellsMeta?.prepared,
    raw?.spells?.prepared,
    profile?.__lssRoot?.spells?.prepared,
  ].find((item) => Array.isArray(item)) || [];
  const bookRaw = [
    profile?.spellsMeta?.book,
    profile?.spells?.book,
    profile?.spellBookIds,
    raw?.spellsMeta?.book,
    raw?.spells?.book,
    profile?.__lssRoot?.spells?.book,
  ].find((item) => Array.isArray(item)) || [];
  const prepared = preparedRaw.map(String);
  const book = bookRaw.map(String);
  const preparedIds = new Set([
    ...prepared,
    ...prepared.map(normalizeMasterSpellLookup),
  ]);

  const candidates = [];
  const append = (value) => {
    if (!value) return;
    if (Array.isArray(value)) value.forEach((item) => candidates.push(item));
  };
  [
    profile.spellCards,
    profile.spellsCards,
    profile?.spellsMeta?.cards,
    profile?.spellsMeta?.preparedExpanded,
    profile?.spellsMeta?.bookExpanded,
    profile?.spellsMeta?.externalResolved,
    profile.preparedSpellsExpanded,
    profile.bookSpellsExpanded,
    profile.spellsExpanded,
    profile.spellbook,
    profile.spellsList,
    profile?.combat_profile?.spells,
    raw.spellCards,
    raw.spellsCards,
    raw?.spellsMeta?.cards,
    raw?.spellsMeta?.preparedExpanded,
    raw?.spellsMeta?.bookExpanded,
    raw?.spellsExpanded,
  ].forEach(append);

  // Only use primitive prepared/book values as a fallback when they are readable
  // names. Original LSS Mongo ObjectIds are preserved for diagnostics but never
  // rendered as fake spell names.
  if (!candidates.length) [...prepared, ...book].forEach((item) => {
    if (!isMasterExternalSpellObjectId(item)) candidates.push(item);
  });

  const merged = new Map();
  candidates.forEach((spell, index) => {
    const normalized = normalizeLssCombatSpell(spell, index, preparedIds);
    if (!normalized) return;
    const lookup = normalizeMasterSpellLookup(normalized.name);
    const key = String(normalized.catalog_id || normalized.external_id || lookup || normalized.id).toLowerCase();
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, normalized);
      return;
    }
    const previousScore = Object.values(previous).filter((value) => value !== "" && value !== null && value !== undefined && value !== false).length;
    const nextScore = Object.values(normalized).filter((value) => value !== "" && value !== null && value !== undefined && value !== false).length;
    merged.set(key, {
      ...(nextScore >= previousScore ? previous : normalized),
      ...(nextScore >= previousScore ? normalized : previous),
      prepared: Boolean(previous.prepared || normalized.prepared),
    });
  });

  return Array.from(merged.values()).sort((a, b) => {
    if (Boolean(a.prepared) !== Boolean(b.prepared)) return a.prepared ? -1 : 1;
    if (safeNumber(a.level, 0) !== safeNumber(b.level, 0)) return safeNumber(a.level, 0) - safeNumber(b.level, 0);
    return String(a.name).localeCompare(String(b.name), "ru");
  });
}
function getLssAttacksSnapshot(profile = {}) {
  const weapons = safeArray(profile.weaponsList || profile.weapons || profile.attacksList);
  return weapons.map((weapon, index) => {
    const source = weapon && typeof weapon === "object" ? weapon : { name: weapon };
    const ability = displayText(source.ability, "str").toLowerCase();
    const abilities = getLssAbilityMap(profile);
    const proficiency = Math.max(0, safeNumber(profile.proficiency || profile.proficiency_bonus, 2));
    const explicit = unwrapCombatProfileValue(source.mod?.value ?? source.mod ?? source.attack_bonus, null);
    const attackBonus = explicit === null || explicit === ""
      ? safeNumber(abilities[ability]?.modifier, 0) + (source.isProf ? proficiency : 0) + safeNumber(unwrapCombatProfileValue(source.modBonus, 0), 0)
      : safeNumber(String(explicit).replace(/[^\d+-]/g, ""), 0);
    return {
      id: String(source.id || source.item_id || `lss-attack-${index}`),
      name: displayName(unwrapCombatProfileValue(source.name, ""), `Атака ${index + 1}`),
      attack_bonus: attackBonus,
      damage: displayText(unwrapCombatProfileValue(source.dmg ?? source.damage, ""), ""),
      damage_type: displayText(source.damage_type || source.type, ""),
      ability,
      proficient: Boolean(source.isProf),
      range: displayText(source.range || source.reach, ""),
      notes: displayText(unwrapCombatProfileValue(source.notes, ""), ""),
      source_kind: "lss",
      raw: cloneCombatProfileValue(source, {}),
    };
  });
}

function getLssFeatureSnapshot(profile = {}) {
  const candidates = [profile.features, profile.class_features, profile.traits, profile.source_grants, profile.grants];
  const list = candidates.find((item) => Array.isArray(item) && item.length) || [];
  const normalized = safeArray(list).map((feature, index) => {
    if (typeof feature === "string") return { id: `feature-${index}`, name: feature, description: "", source_kind: "lss" };
    return {
      id: String(feature?.id || feature?.key || `feature-${index}`),
      name: displayName(feature?.name || feature?.title || feature?.label, `Особенность ${index + 1}`),
      description: displayText(feature?.description || feature?.text || feature?.details, ""),
      action_type: displayText(feature?.action_type || feature?.activation, ""),
      source_kind: displayText(feature?.source_kind || feature?.source, "lss"),
      raw: cloneCombatProfileValue(feature, {}),
    };
  });
  if (displayText(profile.attacks, "")) normalized.push({ id: "lss-features-text", name: "Классовые особенности", description: displayText(profile.attacks, ""), source_kind: "lss" });
  return normalized;
}


const MASTER_COMBAT_SKILL_ABILITY = {
  athletics: "str", "атлетика": "str",
  acrobatics: "dex", "акробатика": "dex",
  sleight_of_hand: "dex", sleight: "dex", "ловкость рук": "dex",
  stealth: "dex", "скрытность": "dex",
  arcana: "int", "магия": "int",
  history: "int", "история": "int",
  investigation: "int", "анализ": "int", "расследование": "int",
  nature: "int", "природа": "int",
  religion: "int", "религия": "int",
  animal_handling: "wis", "уход за животными": "wis",
  insight: "wis", "проницательность": "wis",
  medicine: "wis", "медицина": "wis",
  perception: "wis", "восприятие": "wis",
  survival: "wis", "выживание": "wis",
  deception: "cha", "обман": "cha",
  intimidation: "cha", "запугивание": "cha",
  performance: "cha", "выступление": "cha",
  persuasion: "cha", "убеждение": "cha",
};

const MASTER_ARMOR_NAME_RULES = [
  { re: /(shield|щит)/i, kind: "shield", bonus: 2, label: "Щит" },
  { re: /(studded\s*leather|кл[её]пан(?:ая|ой)?\s+кож)/i, kind: "light", base: 12, label: "Клёпаная кожаная броня" },
  { re: /(padded|ст[её]ган)/i, kind: "light", base: 11, label: "Стёганая броня" },
  { re: /(^|\s)(leather|кожан(?:ая|ой)?\s+брон)/i, kind: "light", base: 11, label: "Кожаная броня" },
  { re: /(half\s*plate|полулат)/i, kind: "medium", base: 15, label: "Полулаты" },
  { re: /(breastplate|кирас)/i, kind: "medium", base: 14, label: "Кираса" },
  { re: /(scale\s*mail|чешуйчат)/i, kind: "medium", base: 14, label: "Чешуйчатый доспех" },
  { re: /(chain\s*shirt|кольчужн(?:ая|ой)\s+рубах)/i, kind: "medium", base: 13, label: "Кольчужная рубаха" },
  { re: /(^|\s)(hide|шкурн)/i, kind: "medium", base: 12, label: "Шкурный доспех" },
  { re: /(plate\s*armor|полный\s+лат|латн(?:ый|ая)|доспехи?\s+латы)/i, kind: "heavy", base: 18, label: "Латы" },
  { re: /(splint|наборн(?:ый|ая)\s+доспех)/i, kind: "heavy", base: 17, label: "Наборный доспех" },
  { re: /(chain\s*mail|кольчужн(?:ый|ая)\s+доспех)/i, kind: "heavy", base: 16, label: "Кольчужный доспех" },
  { re: /(ring\s*mail|кольчат)/i, kind: "heavy", base: 14, label: "Кольчатый доспех" },
];

function normalizeMasterAbilityCode(value, fallback = "str") {
  const raw = displayText(value, fallback).toLowerCase().trim();
  const aliases = {
    str: ["str", "strength", "сила", "сил"],
    dex: ["dex", "dexterity", "ловкость", "лов"],
    con: ["con", "constitution", "телосложение", "тел"],
    int: ["int", "intelligence", "интеллект", "инт"],
    wis: ["wis", "wisdom", "мудрость", "мдр", "муд"],
    cha: ["cha", "charisma", "харизма", "хар"],
  };
  return Object.entries(aliases).find(([, list]) => list.some((item) => raw === item || raw.startsWith(`${item}:`) || raw.startsWith(`${item} `)))?.[0] || fallback;
}

function parseMasterSignedNumber(value, fallback = 0) {
  const direct = unwrapCombatProfileValue(value, null);
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  const match = displayText(direct, "").replace(/\s+/g, "").match(/[+-]?\d+(?:[.,]\d+)?/);
  return match ? safeNumber(match[0].replace(",", "."), fallback) : fallback;
}

function getMasterItemName(item = {}, fallback = "Предмет") {
  return displayName(item?.name || item?.title || item?.item_name || item?.label, fallback);
}

function getMasterItemText(item = {}) {
  return [
    getMasterItemName(item, ""), item?.category, item?.type, item?.item_type, item?.subtype,
    item?.slot, item?.equipment_slot, item?.properties, item?.tags, item?.description, item?.notes,
  ].map((value) => displayText(value, "")).filter(Boolean).join(" ").toLowerCase();
}

function isMasterItemEquipped(item = {}) {
  if (!item || typeof item !== "object") return false;
  if ([item.equipped, item.is_equipped, item.isEquipped, item.worn, item.is_worn].some((value) => value === true || value === 1 || String(value).toLowerCase() === "true")) return true;
  const state = displayText(item.state || item.status || item.location, "").toLowerCase();
  if (/(equipped|worn|надет|экипирован|в руке|основная рука|offhand|mainhand)/i.test(state)) return true;
  return Boolean(displayText(item.equipped_slot || item.equipment_slot || item.worn_slot, ""));
}

function collectMasterEquippedItems(profile = {}, raw = {}, inventory = []) {
  const explicit = [
    profile.equipped_items, profile.equippedItems, profile.equipment_items,
    raw.equipped_items, raw.equippedItems, raw.equipment_items,
  ].find((list) => Array.isArray(list) && list.length) || [];
  const inferred = safeArray(inventory).filter(isMasterItemEquipped);
  const source = [...safeArray(explicit), ...inferred];
  const seen = new Set();
  return source.map((item, index) => cloneCombatProfileValue(item, item)).filter((item, index) => {
    const key = String(item?.id || item?.item_id || item?.uuid || `${getMasterItemName(item, "item")}|${item?.slot || item?.equipment_slot || index}`).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function getMasterArmorDescriptor(item = {}) {
  const text = getMasterItemText(item);
  const rule = MASTER_ARMOR_NAME_RULES.find((candidate) => candidate.re.test(text));
  const rawKind = displayText(item.armor_type || item.armour_type || item.weight_class || item.proficiency_type, "").toLowerCase();
  const kind = /(light|л[её]гк)/i.test(rawKind) ? "light"
    : /(medium|средн)/i.test(rawKind) ? "medium"
      : /(heavy|тяж[её]л)/i.test(rawKind) ? "heavy"
        : rule?.kind || "";
  const explicitBase = [item.base_ac, item.ac_base, item.armor_class_base, item.base_armor_class]
    .map((value) => parseMasterSignedNumber(value, 0)).find((value) => value > 0) || 0;
  const directAc = [item.armor_class, item.ac]
    .map((value) => parseMasterSignedNumber(value, 0)).find((value) => value > 0) || 0;
  const explicitBonus = parseMasterSignedNumber(item.ac_bonus ?? item.armor_class_bonus ?? item.defense_bonus, 0);
  const shield = kind === "shield" || /(shield|щит)/i.test(text);
  return {
    item,
    name: getMasterItemName(item),
    kind: shield ? "shield" : kind,
    base: explicitBase || (shield ? 0 : directAc) || safeNumber(rule?.base, 0),
    bonus: shield ? (explicitBonus || directAc || safeNumber(rule?.bonus, 2)) : explicitBonus,
    maxDex: item.max_dex_bonus === null || item.max_dex_bonus === undefined
      ? (kind === "medium" ? 2 : kind === "heavy" ? 0 : null)
      : parseMasterSignedNumber(item.max_dex_bonus, kind === "medium" ? 2 : 0),
    label: rule?.label || getMasterItemName(item),
  };
}

function getMasterEffectText(effect = {}) {
  if (typeof effect === "string") return effect;
  return [effect?.name, effect?.title, effect?.description, effect?.text, effect?.notes, effect?.effect]
    .map((value) => displayText(value, "")).filter(Boolean).join(" ");
}

function readMasterModifierField(source = {}, keys = []) {
  for (const key of keys) {
    if (source?.[key] !== undefined && source?.[key] !== null && source?.[key] !== "") return parseMasterSignedNumber(source[key], 0);
    if (source?.modifiers?.[key] !== undefined) return parseMasterSignedNumber(source.modifiers[key], 0);
    if (source?.bonuses?.[key] !== undefined) return parseMasterSignedNumber(source.bonuses[key], 0);
    if (source?.stats?.[key] !== undefined) return parseMasterSignedNumber(source.stats[key], 0);
  }
  return 0;
}

function parseMasterEffectModifiers(effect = {}, direction = 1) {
  const source = effect && typeof effect === "object" ? effect : { name: effect };
  const text = getMasterEffectText(source);
  const signed = (value) => {
    const number = parseMasterSignedNumber(value, 0);
    if (!number) return 0;
    return direction < 0 && number > 0 ? -number : number;
  };
  const regexSigned = (patterns = []) => {
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return signed(match[1]);
    }
    return 0;
  };
  const direct = {
    ac: signed(readMasterModifierField(source, ["ac_bonus", "armor_class_bonus", "ac", "armor_class"])),
    speed: signed(readMasterModifierField(source, ["speed_bonus", "movement_bonus", "speed", "movement"])),
    initiative: signed(readMasterModifierField(source, ["initiative_bonus", "initiative"])),
    attack: signed(readMasterModifierField(source, ["attack_bonus", "to_hit_bonus", "hit_bonus"])),
    damage: signed(readMasterModifierField(source, ["damage_bonus", "weapon_damage_bonus"])),
    spell_attack: signed(readMasterModifierField(source, ["spell_attack_bonus", "spell_hit_bonus"])),
    save_dc: signed(readMasterModifierField(source, ["save_dc_bonus", "spell_save_dc_bonus", "dc_bonus"])),
  };
  if (!direct.ac) direct.ac = regexSigned([/(?:\bAC\b|КД)\s*([+-]\s*\d+)/i]);
  if (!direct.speed) direct.speed = regexSigned([/(?:скорост\w*|movement|speed)\s*([+-]\s*\d+)/i]);
  if (!direct.initiative) direct.initiative = regexSigned([/(?:инициатив\w*|initiative)\s*([+-]\s*\d+)/i]);
  if (!direct.attack) direct.attack = regexSigned([/(?:бонус\s+атак\w*|attack(?:\s+roll)?s?)\s*([+-]\s*\d+)/i]);
  if (!direct.damage) direct.damage = regexSigned([/(?:урон\w*|damage)\s*([+-]\s*\d+)/i]);
  if (!direct.spell_attack) direct.spell_attack = regexSigned([/(?:атака\s+заклинани\w*|spell\s+attack)\s*([+-]\s*\d+)/i]);
  if (!direct.save_dc) direct.save_dc = regexSigned([/(?:Сл|DC)\s*([+-]\s*\d+)/i]);
  return direct;
}

function collectMasterEffectModifiers(buffs = [], debuffs = []) {
  const total = { ac: 0, speed: 0, initiative: 0, attack: 0, damage: 0, spell_attack: 0, save_dc: 0 };
  const sources = [];
  const consume = (effect, direction, kind) => {
    const mods = parseMasterEffectModifiers(effect, direction);
    const applied = Object.entries(mods).filter(([, value]) => value !== 0);
    if (!applied.length) return;
    applied.forEach(([key, value]) => { total[key] += value; });
    sources.push({ name: displayName(effect?.name || effect?.title || effect, kind === "debuff" ? "Дебафф" : "Бафф"), kind, modifiers: mods });
  };
  safeArray(buffs).forEach((effect) => consume(effect, 1, "buff"));
  safeArray(debuffs).forEach((effect) => consume(effect, -1, "debuff"));
  return { total, sources };
}

function normalizeMasterSavingThrows(profile = {}, abilities = {}, proficiencyBonus = 2) {
  const source = profile.saves && typeof profile.saves === "object" ? profile.saves : {};
  const profText = displayText(profile.saving_throw_proficiencies || profile.save_proficiencies || profile.proficiencies?.saves, "").toLowerCase();
  const out = {};
  Object.keys(abilities).forEach((code) => {
    const aliases = { str: ["str", "strength", "сила"], dex: ["dex", "dexterity", "ловкость"], con: ["con", "constitution", "телосложение"], int: ["int", "intelligence", "интеллект"], wis: ["wis", "wisdom", "мудрость"], cha: ["cha", "charisma", "харизма"] }[code] || [code];
    const rawSave = aliases.map((key) => source[key]).find((value) => value !== undefined);
    const saveObject = rawSave && typeof rawSave === "object" ? rawSave : {};
    const explicit = rawSave === undefined ? null : parseMasterSignedNumber(saveObject.total ?? saveObject.value ?? saveObject.modifier ?? saveObject.bonus ?? rawSave, null);
    const proficient = Boolean(saveObject.proficient ?? saveObject.isProf ?? saveObject.is_proficient) || aliases.some((key) => profText.includes(key));
    const abilityMod = safeNumber(abilities[code]?.modifier, 0);
    out[code] = {
      total: explicit === null ? abilityMod + (proficient ? proficiencyBonus : 0) : safeNumber(explicit, abilityMod),
      proficient,
      ability: code,
    };
  });
  return out;
}

function normalizeMasterSkills(profile = {}, abilities = {}, proficiencyBonus = 2) {
  const source = profile.skills && typeof profile.skills === "object" ? profile.skills : {};
  const out = {};
  Object.entries(source).forEach(([key, value]) => {
    const normalizedKey = key.toLowerCase().trim();
    const skill = value && typeof value === "object" ? value : {};
    const ability = normalizeMasterAbilityCode(skill.ability || MASTER_COMBAT_SKILL_ABILITY[normalizedKey] || "wis", "wis");
    const proficient = Boolean(skill.proficient ?? skill.isProf ?? skill.is_proficient);
    const expertise = Boolean(skill.expertise ?? skill.isExpertise);
    const explicit = parseMasterSignedNumber(skill.total ?? skill.value ?? skill.modifier ?? skill.bonus ?? value, null);
    const base = safeNumber(abilities[ability]?.modifier, 0) + (proficient ? proficiencyBonus : 0) + (expertise ? proficiencyBonus : 0);
    out[key] = { total: explicit === null ? base : safeNumber(explicit, base), ability, proficient, expertise };
  });
  return out;
}

function looksLikeMasterWeapon(item = {}) {
  const text = getMasterItemText(item);
  return Boolean(item.damage || item.dmg || item.damage_dice || item.weapon_damage || item.attack_bonus || item.to_hit)
    || /(weapon|оруж|меч|лук|арбалет|кинжал|топор|молот|булав|копь|посох|рапир|дубин|sword|bow|crossbow|dagger|axe|mace|spear|staff)/i.test(text);
}

function buildMasterItemAttack(item = {}, index = 0, abilities = {}, proficiencyBonus = 2, effectModifiers = {}) {
  if (!looksLikeMasterWeapon(item)) return null;
  const text = getMasterItemText(item);
  const ranged = /(ranged|дальнобойн|лук|арбалет|bow|crossbow)/i.test(text);
  const finesse = /(finesse|фехтовальн|рапир|кинжал|rapier|dagger)/i.test(text);
  const ability = normalizeMasterAbilityCode(item.ability || item.attack_ability || (ranged || finesse ? "dex" : "str"), ranged || finesse ? "dex" : "str");
  const proficient = item.proficient === false || item.isProf === false ? false : true;
  const explicitAttack = item.attack_bonus ?? item.to_hit ?? item.hit_bonus ?? item.mod?.value ?? item.mod;
  const abilityMod = safeNumber(abilities[ability]?.modifier, 0);
  const attackBonus = explicitAttack === undefined || explicitAttack === null || explicitAttack === ""
    ? abilityMod + (proficient ? proficiencyBonus : 0) + safeNumber(effectModifiers.attack, 0)
    : parseMasterSignedNumber(explicitAttack, abilityMod + (proficient ? proficiencyBonus : 0)) + safeNumber(effectModifiers.attack, 0);
  const damage = displayText(item.damage_dice || item.weapon_damage || item.dmg || item.damage, "");
  return {
    id: String(item.id || item.item_id || item.uuid || `equipment-attack-${index}`),
    name: getMasterItemName(item, `Оружие ${index + 1}`),
    attack_bonus: attackBonus,
    damage: damage || String(Math.max(1, 1 + abilityMod + safeNumber(effectModifiers.damage, 0))),
    damage_type: displayText(item.damage_type || item.weapon_damage_type, ""),
    ability,
    proficient,
    range: displayText(item.range || item.reach, ranged ? "дальняя" : "5 фт."),
    notes: displayText(item.notes || item.description, ""),
    source_kind: "equipment",
    item_id: item.id || item.item_id || null,
    raw: cloneCombatProfileValue(item, {}),
  };
}

function mergeMasterCombatAttacks(existing = [], equippedItems = [], abilities = {}, proficiencyBonus = 2, effectModifiers = {}) {
  const source = [...safeArray(existing)];
  safeArray(equippedItems).forEach((item, index) => {
    const attack = buildMasterItemAttack(item, index, abilities, proficiencyBonus, effectModifiers);
    if (attack) source.push(attack);
  });
  if (!source.length) {
    const strength = safeNumber(abilities.str?.modifier, 0);
    source.push({
      id: "unarmed-strike",
      name: "Безоружный удар",
      attack_bonus: strength + proficiencyBonus + safeNumber(effectModifiers.attack, 0),
      damage: String(Math.max(1, 1 + strength + safeNumber(effectModifiers.damage, 0))),
      damage_type: "дробящий",
      ability: "str",
      proficient: true,
      range: "5 фт.",
      source_kind: "rules",
    });
  }
  const seen = new Set();
  return source.map((attack, index) => {
    const item = attack && typeof attack === "object" ? { ...attack } : { name: displayText(attack, `Атака ${index + 1}`) };
    const key = `${displayText(item.id, "")}|${displayText(item.name, "")}|${displayText(item.damage || item.damage_dice, "")}`.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    if (item.attack_bonus !== undefined) item.attack_bonus = safeNumber(item.attack_bonus, 0) + (item.source_kind === "equipment" ? 0 : safeNumber(effectModifiers.attack, 0));
    return item;
  }).filter(Boolean);
}

function resolveMasterLssCombatProfile(base = {}, profile = {}, raw = {}) {
  const abilities = base.abilities || getLssAbilityMap(profile);
  const dexMod = safeNumber(abilities.dex?.modifier, 0);
  const proficiencyBonus = Math.max(0, safeNumber(base.proficiency_bonus, 2));
  const inventory = safeArray(base.inventory);
  const equippedItems = collectMasterEquippedItems(profile, raw, inventory);
  const armor = equippedItems.map(getMasterArmorDescriptor);
  const bodyArmor = armor.filter((item) => item.kind && item.kind !== "shield" && item.base > 0)
    .map((item) => {
      const dexContribution = item.kind === "heavy" ? 0 : item.maxDex === null ? dexMod : Math.min(dexMod, item.maxDex);
      return { ...item, total: item.base + dexContribution };
    })
    .sort((a, b) => b.total - a.total)[0] || null;
  const shield = armor.filter((item) => item.kind === "shield").sort((a, b) => b.bonus - a.bonus)[0] || null;
  const passiveAcItems = armor.filter((item) => item.kind !== "shield" && !item.base && item.bonus)
    .reduce((sum, item) => sum + safeNumber(item.bonus, 0), 0);
  const unarmoredAc = 10 + dexMod;
  const equipmentAc = (bodyArmor ? bodyArmor.total : unarmoredAc) + safeNumber(shield?.bonus, 0) + passiveAcItems;
  const explicitAcRaw = profile.ac ?? raw.ac ?? profile.armor_class ?? raw.armor_class ?? profile.vitality?.ac ?? raw.vitality?.ac;
  const explicitAc = explicitAcRaw === undefined || explicitAcRaw === null || explicitAcRaw === "" ? 0 : Math.max(0, parseMasterSignedNumber(explicitAcRaw, 0));
  const effects = collectMasterEffectModifiers(base.buffs, base.debuffs);
  const baseAc = Math.max(unarmoredAc, equipmentAc, explicitAc || 0);
  const finalAc = Math.max(0, baseAc + safeNumber(effects.total.ac, 0));
  const explicitSpeed = Math.max(0, safeNumber(base.speed, 30));
  const finalSpeed = Math.max(0, explicitSpeed + safeNumber(effects.total.speed, 0));
  const explicitInitiativeRaw = profile.initiative ?? raw.initiative ?? profile.vitality?.initiative ?? raw.vitality?.initiative;
  const initiativeBase = explicitInitiativeRaw === undefined || explicitInitiativeRaw === null || explicitInitiativeRaw === ""
    ? dexMod
    : parseMasterSignedNumber(explicitInitiativeRaw, dexMod);
  const finalInitiative = initiativeBase + safeNumber(effects.total.initiative, 0);
  const spellAbility = normalizeMasterAbilityCode(base.spellcasting?.ability || profile?.spellsInfo?.base?.code || profile?.spellcasting?.ability || "int", "int");
  const spellModifier = safeNumber(abilities[spellAbility]?.modifier, 0);
  const explicitSpellAttack = base.spellcasting?.attack_bonus ?? base.spellcasting?.spell_attack;
  const explicitSaveDc = base.spellcasting?.save_dc ?? base.spellcasting?.spell_save_dc;
  const spellcasting = {
    ...cloneCombatProfileValue(base.spellcasting, {}),
    ability: spellAbility,
    attack_bonus: (explicitSpellAttack === undefined || explicitSpellAttack === null || explicitSpellAttack === ""
      ? spellModifier + proficiencyBonus
      : parseMasterSignedNumber(explicitSpellAttack, spellModifier + proficiencyBonus)) + safeNumber(effects.total.spell_attack, 0),
    save_dc: (explicitSaveDc === undefined || explicitSaveDc === null || explicitSaveDc === ""
      ? 8 + spellModifier + proficiencyBonus
      : parseMasterSignedNumber(explicitSaveDc, 8 + spellModifier + proficiencyBonus)) + safeNumber(effects.total.save_dc, 0),
  };
  const saves = normalizeMasterSavingThrows({ ...profile, saves: base.saves }, abilities, proficiencyBonus);
  const skills = normalizeMasterSkills({ ...profile, skills: base.skills }, abilities, proficiencyBonus);
  const attacks = mergeMasterCombatAttacks(base.attacks, equippedItems, abilities, proficiencyBonus, effects.total);
  const warnings = [];
  if (!equippedItems.length) warnings.push("Не найдены предметы со статусом «экипировано»: КД рассчитан от явного значения LSS или 10 + Ловкость.");
  if (!bodyArmor && explicitAc <= 10) warnings.push("Броня не распознана; используется бездоспешный КД.");
  if (!safeArray(base.spells).length) warnings.push("В боевом профиле нет развёрнутых заклинаний LSS.");
  const acSources = [
    { label: "Без брони", value: unarmoredAc },
    bodyArmor ? { label: bodyArmor.label, value: bodyArmor.total } : null,
    shield ? { label: shield.label, value: shield.bonus, additive: true } : null,
    passiveAcItems ? { label: "Прочие предметы", value: passiveAcItems, additive: true } : null,
    explicitAc ? { label: "Явный КД LSS", value: explicitAc } : null,
    effects.total.ac ? { label: "Баффы/дебаффы", value: effects.total.ac, additive: true } : null,
  ].filter(Boolean);
  return {
    ...base,
    ac: finalAc,
    speed: finalSpeed,
    initiative: finalInitiative,
    saves,
    skills,
    attacks,
    spellcasting,
    equipped_items: equippedItems,
    combat_profile: {
      version: "round50",
      resolved_at: new Date().toISOString(),
      final: {
        ac: finalAc,
        speed: finalSpeed,
        initiative: finalInitiative,
        proficiency_bonus: proficiencyBonus,
        spell_attack: spellcasting.attack_bonus,
        spell_save_dc: spellcasting.save_dc,
      },
      armor: {
        unarmored_ac: unarmoredAc,
        explicit_ac: explicitAc || null,
        body: bodyArmor ? { name: bodyArmor.name, kind: bodyArmor.kind, base: bodyArmor.base, total: bodyArmor.total } : null,
        shield: shield ? { name: shield.name, bonus: shield.bonus } : null,
        sources: acSources,
      },
      effects,
      attacks: attacks.map((attack) => ({ id: attack.id, name: attack.name, attack_bonus: attack.attack_bonus, damage: attack.damage || attack.damage_dice, damage_type: attack.damage_type, source_kind: attack.source_kind })),
      equipped_items: equippedItems.map((item) => ({ id: item.id || item.item_id || null, name: getMasterItemName(item), slot: displayText(item.slot || item.equipment_slot || item.equipped_slot, "") })),
      warnings,
    },
  };
}

function normalizeMasterCompiledAbilities(compiledAbilities = {}, fallback = {}) {
  const out = cloneCombatProfileValue(fallback, {});
  ["str", "dex", "con", "int", "wis", "cha"].forEach((key) => {
    const source = compiledAbilities?.[key] || {};
    const fallbackSource = fallback?.[key] || {};
    const score = Math.max(1, safeNumber(source.score ?? fallbackSource.score ?? fallbackSource.value ?? fallbackSource, 10));
    const modifier = safeNumber(source.modifier, Math.floor((score - 10) / 2));
    out[key] = { score, modifier };
  });
  return out;
}

function normalizeMasterCompiledSaves(compiledAbilities = {}, fallback = {}) {
  const out = cloneCombatProfileValue(fallback, {});
  ["str", "dex", "con", "int", "wis", "cha"].forEach((key) => {
    const source = compiledAbilities?.[key] || {};
    const fallbackSource = fallback?.[key] || {};
    const modifier = safeNumber(source.save, safeNumber(fallbackSource.modifier ?? fallbackSource.value ?? fallbackSource.check, safeNumber(source.modifier, 0)));
    const proficient = Boolean(source.save_proficient ?? fallbackSource.isProf ?? fallbackSource.proficient);
    out[key] = {
      ...cloneCombatProfileValue(fallbackSource, {}),
      modifier,
      total: modifier,
      value: modifier,
      isProf: proficient,
      proficient,
      source: "lss_compiled",
    };
  });
  return out;
}

function normalizeMasterCompiledWeapon(raw = {}, index = 0) {
  const formula = displayText(raw.formula || raw.damage_dice || raw.damage || raw.damage_raw, "").replace(/(\d)\s*[кК]\s*(\d)/g, "$1d$2").replace(/\s+/g, "");
  return {
    id: displayText(raw.id || raw.item_instance_id || raw.catalog_id, `compiled-attack-${index + 1}`),
    name: displayText(raw.name || raw.source_name, `Атака ${index + 1}`),
    attack_bonus: safeNumber(raw.attack_bonus ?? raw.to_hit ?? raw.bonus, 0),
    damage_dice: formula,
    damage: formula,
    damage_type: displayText(raw.damage_type, ""),
    range: displayText(raw.range, raw.attack_type === "ranged" ? "" : "5 ft"),
    reach_ft: Math.max(0, safeNumber(raw.reach_ft, raw.attack_type === "melee" ? 5 : 0)),
    attack_type: displayText(raw.attack_type, "melee"),
    ability: displayText(raw.ability, ""),
    proficient: Boolean(raw.proficient),
    source_kind: displayText(raw.source_type, "lss_compiled"),
    source_id: displayText(raw.source_id || raw.catalog_id, ""),
    source_text: displayText(raw.notes || raw.damage_raw || raw.source_text, ""),
    formula_valid: raw.formula_valid !== false && Boolean(formula),
  };
}

function normalizeMasterCompiledClassProgression(compiled = {}) {
  const progressionRows = safeArray(compiled?.progression?.class_levels);
  const identityRows = safeArray(compiled?.identity?.classes);
  const sourceRows = progressionRows.length ? progressionRows : identityRows;
  const seen = new Set();
  return sourceRows.map((raw, index) => {
    const classId = displayText(raw?.class_id || raw?.id, `class-${index + 1}`);
    const level = Math.max(1, safeNumber(raw?.level || raw?.class_level, 1));
    const key = classId.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    return {
      class_id: classId,
      class_name: displayText(raw?.class_name || raw?.label || raw?.name, classId),
      level,
      subclass_id: displayText(raw?.subclass_id, ""),
      subclass_name: displayText(raw?.subclass_name || raw?.subclass, ""),
      is_starting_class: Boolean(raw?.is_starting_class ?? index === 0),
      requirement: cloneCombatProfileValue(raw?.requirement, null),
      subclass_unlock_level: Math.max(1, safeNumber(raw?.subclass_unlock_level, 1)),
    };
  }).filter(Boolean);
}

function normalizeMasterCompiledPactMagic(compiled = {}, legacyPact = null) {
  const expected = compiled?.spellcasting?.expected_slots?.pact;
  const actual = compiled?.spellcasting?.actual_pact;
  if (!expected && !actual && !legacyPact) return null;
  const total = Math.max(0, safeNumber(expected?.slots ?? actual?.total ?? legacyPact?.total, 0));
  const level = Math.max(1, safeNumber(expected?.level ?? actual?.level ?? legacyPact?.level, 1));
  const used = Math.max(0, Math.min(total || Number.MAX_SAFE_INTEGER, safeNumber(actual?.filled ?? actual?.used ?? legacyPact?.used, 0)));
  return {
    pool_id: "pact-magic",
    pool_type: "pact",
    class_id: displayText(expected?.class_id || compiled?.spellcasting?.classes?.find?.((row) => row?.caster_kind === "pact")?.class_id, "warlock"),
    class_level: Math.max(1, safeNumber(expected?.class_level || compiled?.spellcasting?.classes?.find?.((row) => row?.caster_kind === "pact")?.class_level, 1)),
    slot_level: level,
    level,
    total,
    used,
    remaining: Math.max(0, total - used),
    restore: "short_rest",
    source: "lss_compiled_pact",
  };
}

function normalizeMasterCompiledSpellSlots(compiled = {}, legacySlots = []) {
  const spellcasting = compiled?.spellcasting || {};
  const actualMap = spellcasting.actual_slots && typeof spellcasting.actual_slots === "object" ? spellcasting.actual_slots : {};
  const expected = safeArray(spellcasting.expected_slots?.slots);
  const legacy = normalizeMasterRuntimeSpellSlots(legacySlots).filter((slot) => !slot.pact && slot.pool_type !== "pact");
  const usedByLevel = new Map(legacy.map((slot) => [slot.level, slot.used]));

  const rows = expected.length
    ? expected.map((slot) => {
      const level = Math.max(1, safeNumber(slot.level, 1));
      const actual = actualMap[String(level)] || {};
      return {
        level,
        total: Math.max(0, safeNumber(slot.total, safeNumber(actual.total, 0))),
        used: Math.max(0, safeNumber(actual.filled ?? actual.used, usedByLevel.get(level) || 0)),
        pool_id: "standard-spell-slots",
        pool_type: "standard",
        source: "lss_compiled_expected",
      };
    })
    : Object.entries(actualMap).map(([key, value]) => ({
      level: Math.max(1, safeNumber(key, safeNumber(value?.level, 1))),
      total: Math.max(0, safeNumber(value?.total, 0)),
      used: Math.max(0, safeNumber(value?.filled ?? value?.used, 0)),
      pool_id: "standard-spell-slots",
      pool_type: "standard",
      source: "lss_compiled_actual",
    }));

  if (rows.length) return normalizeMasterRuntimeSpellSlots(rows);

  // Для чистого колдуна legacy-поле spell_slots всё ещё получает его pact-пул,
  // чтобы текущий Combat Runtime мог тратить ячейки до отдельного UI выбора пула.
  const pact = normalizeMasterCompiledPactMagic(compiled);
  if (pact?.total) {
    return normalizeMasterRuntimeSpellSlots([{
      level: pact.slot_level,
      total: pact.total,
      used: pact.used,
      pact: true,
      pool_id: pact.pool_id,
      pool_type: pact.pool_type,
      source: pact.source,
    }]);
  }
  return legacy;
}

function normalizeMasterCompiledSpellcastingProfiles(compiled = {}, legacySpellcasting = {}) {
  const spellcasting = compiled?.spellcasting || {};
  const proficiencyBonus = Math.max(0, safeNumber(compiled?.progression?.proficiency_bonus, 2));
  const classProgression = normalizeMasterCompiledClassProgression(compiled);
  const classById = new Map(classProgression.map((row) => [String(row.class_id).toLowerCase(), row]));
  const rows = safeArray(spellcasting.classes).map((raw, index) => {
    const classId = displayText(raw?.class_id, `spell-class-${index + 1}`);
    const classRow = classById.get(classId.toLowerCase()) || {};
    const modifier = safeNumber(raw?.modifier, 0);
    const attackBonus = raw?.attack_bonus === null || raw?.attack_bonus === undefined
      ? modifier + proficiencyBonus
      : safeNumber(raw.attack_bonus, modifier + proficiencyBonus);
    const saveDc = raw?.save_dc === null || raw?.save_dc === undefined
      ? 8 + modifier + proficiencyBonus
      : safeNumber(raw.save_dc, 8 + modifier + proficiencyBonus);
    return {
      class_id: classId,
      class_name: displayText(raw?.class_name, classRow.class_name || classId),
      class_level: Math.max(1, safeNumber(raw?.class_level, classRow.level || 1)),
      subclass_id: displayText(raw?.subclass_id, classRow.subclass_id || ""),
      subclass_name: displayText(raw?.subclass_name, classRow.subclass_name || ""),
      caster_kind: displayText(raw?.caster_kind, raw?.type || "none"),
      type: displayText(raw?.type, raw?.caster_kind || "none"),
      ability: displayText(raw?.ability, ""),
      modifier,
      attack_bonus: attackBonus,
      save_dc: saveDc,
      max_spell_level: Math.max(0, safeNumber(raw?.max_spell_level, 0)),
      spell_list_id: displayText(raw?.spell_list_id, ""),
      is_starting_class: Boolean(classRow.is_starting_class),
    };
  });

  const primaryClassId = displayText(compiled?.identity?.class_id || classProgression.find((row) => row.is_starting_class)?.class_id, "");
  const primary = rows.find((row) => row.class_id === primaryClassId) || rows[0] || null;
  const pactMagic = normalizeMasterCompiledPactMagic(compiled, legacySpellcasting?.pact_magic);
  const standardSlots = normalizeMasterCompiledSpellSlots(compiled, legacySpellcasting?.spell_slots || []);
  const pools = [];
  if (standardSlots.length && !(standardSlots.length === 1 && standardSlots[0].pool_type === "pact")) {
    pools.push({
      pool_id: "standard-spell-slots",
      pool_type: "standard",
      label: rows.length > 1 ? "Общие ячейки мультикласса" : "Ячейки заклинаний",
      caster_level: spellcasting?.expected_slots?.caster_level ?? null,
      contributors: safeArray(spellcasting?.expected_slots?.contributors).map((row) => cloneCombatProfileValue(row, {})),
      slots: standardSlots.map((slot) => cloneCombatProfileValue(slot, {})),
      restore: "long_rest",
    });
  }
  if (pactMagic?.total) {
    pools.push({
      pool_id: pactMagic.pool_id,
      pool_type: "pact",
      label: "Магия договора",
      class_id: pactMagic.class_id,
      class_level: pactMagic.class_level,
      slots: [{
        level: pactMagic.slot_level,
        total: pactMagic.total,
        used: pactMagic.used,
        remaining: pactMagic.remaining,
        pool_id: pactMagic.pool_id,
        pool_type: "pact",
      }],
      restore: "short_rest",
    });
  }
  return {
    enabled: Boolean(rows.length),
    type: displayText(spellcasting.type, rows.length > 1 ? "multiclass" : (primary?.type || "none")),
    primary_class_id: primary?.class_id || primaryClassId,
    primary,
    classes: rows,
    standard_slots: standardSlots,
    pact_magic: pactMagic,
    pools,
  };
}

function normalizeMasterCompiledClassResources(compiled = {}, classProgression = []) {
  const classById = new Map(safeArray(classProgression).map((row) => [String(row.class_id).toLowerCase(), row]));
  return safeArray(compiled?.combat?.resources).map((raw, index) => {
    const classId = displayText(raw?.source_class_id || raw?.class_id, "");
    const classRow = classById.get(classId.toLowerCase()) || {};
    const numericTotal = Number(raw?.total);
    const hasNumericTotal = Number.isFinite(numericTotal);
    const total = hasNumericTotal ? Math.max(0, numericTotal) : null;
    const numericCurrent = Number(raw?.current);
    const current = hasNumericTotal
      ? Math.max(0, Math.min(total, Number.isFinite(numericCurrent) ? numericCurrent : total))
      : null;
    return {
      id: displayText(raw?.id, `${classId || "resource"}:${raw?.key || index + 1}`),
      key: displayText(raw?.key, `resource-${index + 1}`),
      label: displayText(raw?.label || raw?.name, `Ресурс ${index + 1}`),
      source_class_id: classId,
      source_class_name: displayText(raw?.source_class_name, classRow.class_name || classId),
      source_class_level: Math.max(0, safeNumber(raw?.source_class_level, classRow.level || 0)),
      total,
      current,
      used: hasNumericTotal ? Math.max(0, total - current) : null,
      formula: displayText(raw?.formula, ""),
      restore: displayText(raw?.restore, "long_rest"),
      activation: displayText(raw?.activation, ""),
      once_per: displayText(raw?.once_per, ""),
      shared_pool: displayText(raw?.shared_pool, ""),
      pool_id: displayText(raw?.shared_pool || raw?.id, `${classId || "resource"}:${raw?.key || index + 1}`),
      source: "lss_compiled",
    };
  });
}

function groupMasterClassResources(resources = []) {
  return safeArray(resources).reduce((acc, resource) => {
    const key = displayText(resource?.source_class_id, "shared") || "shared";
    (acc[key] ||= []).push(cloneCombatProfileValue(resource, {}));
    return acc;
  }, {});
}

function getMasterClassResourceDisplay(resource = {}) {
  const total = Number(resource?.total);
  const current = Number(resource?.current);
  if (Number.isFinite(total) && total > 0) {
    const safeCurrent = Number.isFinite(current) ? Math.max(0, Math.min(total, current)) : total;
    return `${safeCurrent}/${total}`;
  }
  if (resource?.formula) return displayText(resource.formula, "—");
  if (resource?.once_per) return `1/${displayText(resource.once_per, "период")}`;
  if (Number.isFinite(total)) return String(total);
  return "—";
}

function normalizeMasterCompiledFeature(raw = {}, index = 0) {
  const feature = raw && typeof raw === "object" ? raw : { name: raw };
  return {
    id: displayText(feature.id, `compiled-feature-${index + 1}`),
    name: displayText(feature.name || feature.title || feature.label, `Особенность ${index + 1}`),
    description: displayText(feature.raw || feature.description || feature.text || feature.effect, ""),
    activation: displayText(feature.activation || feature.action_type || feature.resource, ""),
    source_type: displayText(feature.source_type, "lss_compiled"),
    source_id: displayText(feature.source_id, ""),
    source_name: displayText(feature.source_name, ""),
    level: feature.level ?? null,
    automation: displayText(feature.automation, "card"),
    review_flags: safeArray(feature.review_flags),
  };
}

function getMasterLssReadiness(compiled = {}, auditOverride = null) {
  const audit = auditOverride && typeof auditOverride === "object"
    ? auditOverride
    : (compiled?.audit && typeof compiled.audit === "object" ? compiled.audit : {});
  const blockingKeys = safeArray(audit.blocking_keys).map(String);
  const errorCount = Math.max(0, safeNumber(audit.counts?.error, 0));
  const warningCount = Math.max(0, safeNumber(audit.counts?.warning, 0));
  const ready = Boolean(audit.ready_for_combat) && !blockingKeys.length && errorCount === 0;
  const status = ready ? (warningCount ? "review" : "ready") : "blocked";
  return {
    status,
    ready_for_combat: ready,
    has_warnings: warningCount > 0 || Boolean(audit.has_warnings),
    warning_count: warningCount,
    error_count: errorCount,
    blocking_keys: blockingKeys,
    repairable_keys: safeArray(audit.repairable_keys).map(String),
    rows: safeArray(audit.rows).map((row) => cloneCombatProfileValue(row, {})),
    source_version: displayText(compiled?.version, ""),
    generated_at: compiled?.generated_at || audit.generated_at || "",
  };
}

function getMasterLssReadinessLabel(readiness = {}) {
  if (readiness.status === "ready") return "Готов к бою";
  if (readiness.status === "review") return "Готов • есть замечания";
  if (readiness.status === "blocked") return `Профиль заблокирован${readiness.blocking_keys?.length ? ` • ${readiness.blocking_keys.length}` : ""}`;
  return "Старый профиль LSS";
}

function mergeMasterCompiledLssSnapshot(legacy = {}, compiled = null, auditOverride = null) {
  if (!compiled || typeof compiled !== "object" || !compiled.identity) {
    return {
      ...legacy,
      lss_bridge_mode: "legacy",
      lss_readiness: {
        status: "legacy",
        ready_for_combat: false,
        has_warnings: true,
        warning_count: 1,
        error_count: 0,
        blocking_keys: [],
        repairable_keys: [],
        rows: [],
        source_version: "",
        generated_at: "",
      },
    };
  }

  const identity = compiled.identity || {};
  const progression = compiled.progression || {};
  const derived = compiled.derived || {};
  const combat = compiled.combat || {};
  const items = compiled.items || {};
  const spellcasting = compiled.spellcasting || {};
  const classProgression = normalizeMasterCompiledClassProgression(compiled);
  const spellcastingContract = normalizeMasterCompiledSpellcastingProfiles(compiled, legacy.spellcasting || {});
  const readiness = getMasterLssReadiness(compiled, auditOverride);
  const abilities = normalizeMasterCompiledAbilities(derived.abilities, legacy.abilities);
  const saves = normalizeMasterCompiledSaves(derived.abilities, legacy.saves);
  const compiledAttacks = safeArray(combat.weapons)
    .map(normalizeMasterCompiledWeapon)
    .filter((attack) => attack.formula_valid || attack.attack_bonus || attack.name);
  const attacks = compiledAttacks.length ? compiledAttacks : safeArray(legacy.attacks);
  const sourceEffects = combat.source_effects || {};
  const compiledFeatures = safeArray(sourceEffects.all).map(normalizeMasterCompiledFeature);
  const itemActions = safeArray(combat.item_actions).map(normalizeMasterCompiledFeature);
  const itemPassives = safeArray(combat.item_passives).map(normalizeMasterCompiledFeature);
  const features = [...compiledFeatures, ...itemActions, ...itemPassives];
  const spellSlots = spellcastingContract.standard_slots;
  const spellSlotPools = spellcastingContract.pools;
  const pactMagic = spellcastingContract.pact_magic;
  const classResources = normalizeMasterCompiledClassResources(compiled, classProgression);
  const classResourcesByClass = groupMasterClassResources(classResources);
  const hitDice = safeArray(progression.hit_dice).map((row) => cloneCombatProfileValue(row, {}));
  const spellCards = sanitizeMasterCombatSpellCollection(spellcasting.cards);
  const spells = spellCards.length ? spellCards : sanitizeMasterCombatSpellCollection(legacy.spells);
  const inventory = safeArray(items.inventory).map((item) => cloneCombatProfileValue(item, item));
  const equippedItems = inventory.filter((item) => item?.equipped);
  const proficiencyBonus = Math.max(0, safeNumber(progression.proficiency_bonus, legacy.proficiency_bonus || 2));
  const attacksPerAction = Math.max(1, safeNumber(combat.extra_attack_count, 1));
  const armorSources = safeArray(items.ac?.sources).map((source) => ({
    label: displayText(source.source_name || source.label || source.type, "Источник КД"),
    value: safeNumber(source.value, 0),
    additive: source.type !== "armor_base",
    source_type: displayText(source.source_type, "item"),
    source_id: displayText(source.source_id, ""),
  }));
  const auditWarnings = readiness.rows
    .filter((row) => row.status === "warning" || row.status === "error")
    .map((row) => `${displayText(row.title, row.key)}: ${displayText(row.detail, "")}`.replace(/:\s*$/, ""));
  const warnings = Array.from(new Set([
    ...safeArray(items.warnings).map(String),
    ...auditWarnings,
  ].filter(Boolean)));

  const combatProfile = {
    version: "master-room-v24-four-profile-party-isolation",
    source_version: displayText(compiled.version, ""),
    resolved_at: new Date().toISOString(),
    level: Math.max(1, safeNumber(identity.level ?? progression.total_level, legacy.level || 1)),
    class_name: displayText(identity.class_name, legacy.class_name),
    subclass: displayText(identity.subclass, legacy.subclass),
    race: displayText(identity.race, legacy.race),
    subrace: displayText(identity.subrace, legacy.subrace),
    attacks_per_action: attacksPerAction,
    final: {
      ac: Math.max(0, safeNumber(derived.ac, legacy.ac || 10)),
      speed: Math.max(0, safeNumber(derived.speed, legacy.speed || 30)),
      initiative: safeNumber(derived.initiative, legacy.initiative || 0),
      proficiency_bonus: proficiencyBonus,
      spell_attack: derived.spell_attack === null || derived.spell_attack === undefined ? legacy.spellcasting?.attack_bonus ?? null : safeNumber(derived.spell_attack, 0),
      spell_save_dc: derived.spell_save_dc === null || derived.spell_save_dc === undefined ? legacy.spellcasting?.save_dc ?? null : safeNumber(derived.spell_save_dc, 0),
    },
    saves,
    armor: {
      explicit_ac: safeNumber(derived.ac_sheet, legacy.ac || 10),
      calculated_ac: derived.ac_equipment_calculated ?? null,
      authoritative: Boolean(derived.ac_source_authoritative),
      sources: armorSources,
    },
    attacks: attacks.map((attack) => ({
      id: attack.id,
      name: attack.name,
      attack_bonus: attack.attack_bonus,
      damage_dice: attack.damage_dice,
      damage_type: attack.damage_type,
      range: attack.range,
      attack_type: attack.attack_type,
      source_kind: attack.source_kind,
    })),
    class_progression: classProgression,
    hit_dice: hitDice,
    spellcasting_profiles: spellcastingContract.classes,
    spell_slot_pools: spellSlotPools,
    pact_magic: pactMagic,
    resources: classResources,
    resources_by_class: classResourcesByClass,
    source_effects: cloneCombatProfileValue(sourceEffects, {}),
    item_actions: itemActions,
    item_passives: itemPassives,
    readiness,
    warnings,
  };

  return {
    ...legacy,
    name: displayText(identity.name, legacy.name),
    class_name: displayText(identity.class_name, legacy.class_name),
    subclass: displayText(identity.subclass, legacy.subclass),
    race: displayText(identity.race, legacy.race),
    subrace: displayText(identity.subrace, legacy.subrace),
    background: displayText(identity.background, legacy.background),
    level: Math.max(1, safeNumber(identity.level ?? progression.total_level, legacy.level || 1)),
    portrait_url: displayText(identity.portrait, legacy.portrait_url),
    hp_current: Math.max(0, safeNumber(derived.hp_current, legacy.hp_current || 0)),
    hp_max: Math.max(1, safeNumber(derived.hp_max, legacy.hp_max || 1)),
    ac: Math.max(0, safeNumber(derived.ac, legacy.ac || 10)),
    speed: Math.max(0, safeNumber(derived.speed, legacy.speed || 30)),
    initiative: safeNumber(derived.initiative, legacy.initiative || 0),
    proficiency_bonus: proficiencyBonus,
    abilities,
    saves,
    attacks,
    attacks_per_action: attacksPerAction,
    spells,
    spell_slots: spellSlots,
    spell_slot_pools: spellSlotPools,
    pact_magic: pactMagic,
    spellcasting_profiles: spellcastingContract.classes,
    class_progression: classProgression,
    hit_dice: hitDice,
    spellcasting: {
      ...cloneCombatProfileValue(legacy.spellcasting, {}),
      ability: displayText(spellcastingContract.primary?.ability || spellcasting.ability, legacy.spellcasting?.ability || "int"),
      type: displayText(spellcastingContract.type, "none"),
      attack_bonus: spellcastingContract.primary?.attack_bonus ?? combatProfile.final.spell_attack,
      save_dc: spellcastingContract.primary?.save_dc ?? combatProfile.final.spell_save_dc,
      primary_class_id: spellcastingContract.primary_class_id,
      classes: spellcastingContract.classes,
      pact_magic: pactMagic,
    },
    features: features.length ? features : safeArray(legacy.features),
    inventory: inventory.length ? inventory : safeArray(legacy.inventory),
    equipped_items: equippedItems.length ? equippedItems : safeArray(legacy.equipped_items),
    conditions: safeArray(compiled.conditions).length ? safeArray(compiled.conditions) : safeArray(legacy.conditions),
    class_resources: classResources,
    class_resources_by_class: classResourcesByClass,
    source_effects: cloneCombatProfileValue(sourceEffects, {}),
    item_actions: itemActions,
    item_passives: itemPassives,
    combat_profile: combatProfile,
    lss_compiled: cloneCombatProfileValue(compiled, {}),
    lss_readiness: readiness,
    lss_bridge_mode: "compiled",
  };
}

function getLssSnapshot() {
  const profile = getLssProfile?.() || {};
  const raw = getLssRaw?.() || {};
  const compiled = getLssCompiledProfile?.() || profile?.__lssCompiled || null;
  const audit = getLssImportAudit?.() || compiled?.audit || profile?.__lssImportAudit || null;
  const info = profile.info || raw.info || {};
  const vitality = profile.vitality || raw.vitality || {};
  const hp = profile.hp || raw.hp || {};
  const abilities = getLssAbilityMap(profile);
  const proficiencyBonus = Math.max(0, safeNumber(unwrapCombatProfileValue(profile.proficiency ?? profile.proficiency_bonus, 2), 2));
  const spellAbility = normalizeMasterAbilityCode(profile?.spellsInfo?.base?.code || profile?.spellcasting?.ability, "int");
  const spellModifier = safeNumber(abilities[spellAbility]?.modifier, 0);
  const sheet = cloneCombatProfileValue(Object.keys(profile).length ? profile : raw, {});
  const inventory = safeArray(profile.inventory || profile.items || raw.inventory || raw.items).map((item) => cloneCombatProfileValue(item, item));
  const equippedItems = collectMasterEquippedItems(profile, raw, inventory);
  const buffs = safeArray(profile.buffs || profile.effects || raw.buffs || raw.effects).map((item) => cloneCombatProfileValue(item, item));
  const debuffs = safeArray(profile.debuffs || raw.debuffs).map((item) => cloneCombatProfileValue(item, item));
  const hpCurrent = safeNumber(unwrapCombatProfileValue(profile.hp_current ?? raw.hp_current ?? hp.current ?? vitality["hp-current"], 10), 10);
  const hpMax = Math.max(1, safeNumber(unwrapCombatProfileValue(profile.hp_max ?? raw.hp_max ?? hp.max ?? vitality["hp-max"], 10), 10));
  const speed = Math.max(0, safeNumber(unwrapCombatProfileValue(profile.speed ?? raw.speed ?? vitality.speed, 30), 30));
  const initiative = safeNumber(unwrapCombatProfileValue(profile.initiative ?? raw.initiative ?? vitality.initiative, abilities.dex?.modifier || 0), abilities.dex?.modifier || 0);
  const ac = Math.max(0, safeNumber(unwrapCombatProfileValue(profile.ac ?? raw.ac ?? profile.armor_class ?? raw.armor_class ?? vitality.ac, 0), 0));
  const spells = getLssSpellsSnapshot(profile, raw);
  const base = {
    name: displayText(profile.name || raw.name || unwrapCombatProfileValue(info.name, ""), ""),
    class_name: displayText(profile.class_name || raw.class_name || unwrapCombatProfileValue(info.class || info.class_name || info.charClass, ""), ""),
    subclass: displayText(profile.subclass || raw.subclass || unwrapCombatProfileValue(info.subclass || info.charSubclass, ""), ""),
    race: displayText(profile.race || raw.race || unwrapCombatProfileValue(info.race, ""), ""),
    subrace: displayText(profile.subrace || raw.subrace || unwrapCombatProfileValue(info.subrace, ""), ""),
    background: displayText(profile.background || raw.background || unwrapCombatProfileValue(info.background, ""), ""),
    level: Math.max(1, safeNumber(unwrapCombatProfileValue(profile.level || raw.level || info.level, 1), 1)),
    portrait_url: displayText(profile.portrait_url || raw.portrait_url || profile.avatar_url || raw.avatar_url || profile.portrait || profile.avatar?.webp || profile.avatar?.jpeg || raw.avatar?.webp || raw.avatar?.jpeg, ""),
    hp_current: Math.max(0, Math.min(hpCurrent, hpMax)),
    hp_max: hpMax,
    temp_hp: Math.max(0, safeNumber(unwrapCombatProfileValue(profile.temp_hp ?? vitality["hp-temp"], 0), 0)),
    ac,
    speed,
    initiative,
    proficiency_bonus: proficiencyBonus,
    abilities,
    saves: cloneCombatProfileValue(profile.saves || raw.saves, {}),
    skills: cloneCombatProfileValue(profile.skills || raw.skills, {}),
    attacks: getLssAttacksSnapshot(profile),
    spells,
    spell_slots: getLssSpellSlotsSnapshot(profile, raw),
    spells_meta: cloneCombatProfileValue(profile?.spellsMeta || raw?.spellsMeta, {}),
    spellcasting: {
      ability: spellAbility,
      attack_bonus: spellModifier + proficiencyBonus,
      save_dc: 8 + spellModifier + proficiencyBonus,
    },
    features: getLssFeatureSnapshot(profile),
    inventory,
    equipped_items: equippedItems,
    buffs,
    debuffs,
    conditions: safeArray(profile.conditions || profile.statuses || raw.conditions),
    resistances: safeArray(profile.resistances || raw.resistances),
    vulnerabilities: safeArray(profile.vulnerabilities || raw.vulnerabilities),
    immunities: safeArray(profile.immunities || raw.immunities),
    sheet,
  };
  const legacyResolved = resolveMasterLssCombatProfile(base, profile, raw);
  return mergeMasterCompiledLssSnapshot(legacyResolved, compiled, audit);
}

function getKnownTraders() {
  const candidates = [
    window.__appFilteredTraders,
    window.__appStateTraders,
    window.__appState?.traders,
  ];
  const list = candidates.find((item) => Array.isArray(item) && item.length) || [];
  return safeArray(list).map((trader, index) => normalizeTraders([{ ...trader, id: trader.id || trader.trader_id || `known_trader_${index}` }])[0]);
}

// Источник выбора существующих предметов из доступного состояния инвентаря, а не новый полноценный каталог.
function getKnownInventoryItems() {
  const candidates = [
    window.__appStateInventory,
    window.__appState?.inventory,
    window.__sharedState?.inventory,
  ];
  const list = candidates.find((item) => Array.isArray(item) && item.length) || [];
  return safeArray(list).map((item, index) => ({
    id: String(item.id || item.item_id || item.uuid || `inventory_item_${index}`),
    name: displayText(item.name || item.title || item.item_name, `Предмет ${index + 1}`),
    category: displayText(item.category || item.type || item.item_type, "Предмет"),
    rarity: displayText(item.rarity || item.quality, ""),
    quantity: safeNumber(item.quantity || item.qty || item.count, 1),
    raw: item,
  }));
}

function extractBestiaryBridgeEntries(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== "object") return [];

  const directKeys = ["entries", "items", "results", "data", "monsters", "creatures", "list"];
  for (const key of directKeys) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") {
      const nested = extractBestiaryBridgeEntries(value);
      if (nested.length) return nested;
    }
  }

  for (const value of Object.values(payload)) {
    if (Array.isArray(value) && value.some((item) => item && typeof item === "object")) return value;
  }

  return [];
}

function getBestiaryBridgeStatusText() {
  const count = safeArray(MASTER_ROOM_STATE.ui.bestiaryBridgeEntries).length;
  if (MASTER_ROOM_STATE.ui.bestiaryBridgeLoading) return `загружаю seed монстров… ${count ? `${count} уже есть` : ""}`.trim();
  if (MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded) return `bridge активен: ${count} записей`;
  if (MASTER_ROOM_STATE.ui.bestiaryBridgeError) return `bridge ошибка: ${MASTER_ROOM_STATE.ui.bestiaryBridgeError}`;
  return "bridge ещё не загружен";
}

function publishBestiaryBridgeEntries(entries = [], source = "") {
  const list = safeArray(entries).filter((entry) => entry && typeof entry === "object");
  MASTER_ROOM_STATE.ui.bestiaryBridgeEntries = list;
  MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded = Boolean(list.length);
  MASTER_ROOM_STATE.ui.bestiaryBridgeLoading = false;
  MASTER_ROOM_STATE.ui.bestiaryBridgeError = list.length ? "" : (MASTER_ROOM_STATE.ui.bestiaryBridgeError || "пустой seed");
  MASTER_ROOM_STATE.ui.bestiaryBridgeSource = source || MASTER_ROOM_STATE.ui.bestiaryBridgeSource || "runtime";
  try {
    window.__dndTraderMasterRoomBestiaryPool = list;
    window.__masterRoomBestiaryMonsterPool = list;
  } catch (_) {}
  return list;
}

// Загрузка справочника монстров для подготовки боя без предварительного открытия энциклопедии.
async function loadBestiaryBridgeEntries(options = {}) {
  if (MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded && safeArray(MASTER_ROOM_STATE.ui.bestiaryBridgeEntries).length) {
    return MASTER_ROOM_STATE.ui.bestiaryBridgeEntries;
  }
  if (MASTER_ROOM_STATE.ui.bestiaryBridgePromise) return MASTER_ROOM_STATE.ui.bestiaryBridgePromise;

  MASTER_ROOM_STATE.ui.bestiaryBridgeLoading = true;
  MASTER_ROOM_STATE.ui.bestiaryBridgeError = "";

  const promise = (async () => {
    for (const url of MASTER_ROOM_BESTIARY_BRIDGE_URLS) {
      try {
        const res = await fetch(url, { cache: "default" });
        if (!res.ok) continue;
        const payload = await res.json();
        const entries = extractBestiaryBridgeEntries(payload);
        const monsters = dedupeMonsterEntries(entries);
        if (monsters.length) {
          publishBestiaryBridgeEntries(monsters, url);
          if (options.toast !== false) showToast(`Пул монстров загружен: ${monsters.length}`);
          return monsters;
        }
      } catch (err) {
        MASTER_ROOM_STATE.ui.bestiaryBridgeError = err?.message || "не удалось прочитать seed";
      }
    }

    MASTER_ROOM_STATE.ui.bestiaryBridgeLoading = false;
    MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded = false;
    MASTER_ROOM_STATE.ui.bestiaryBridgeError = MASTER_ROOM_STATE.ui.bestiaryBridgeError || "seed не найден";
    if (options.toast !== false) showToast("Пул монстров не загрузился: seed Бестиария не найден");
    return [];
  })();

  MASTER_ROOM_STATE.ui.bestiaryBridgePromise = promise;
  try {
    const result = await promise;
    return result;
  } finally {
    MASTER_ROOM_STATE.ui.bestiaryBridgePromise = null;
    MASTER_ROOM_STATE.ui.bestiaryBridgeLoading = false;
    if (options.renderWhenDone) renderMasterRoomStable(options.focusSelector || "#masterRuntimeEnemySearch");
  }
}

function queueBestiaryBridgeLoad(options = {}) {
  if (MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded || MASTER_ROOM_STATE.ui.bestiaryBridgeLoading) return;
  window.setTimeout(() => {
    loadBestiaryBridgeEntries({ renderWhenDone: true, toast: false, ...options }).catch((err) => {
      MASTER_ROOM_STATE.ui.bestiaryBridgeLoading = false;
      MASTER_ROOM_STATE.ui.bestiaryBridgeError = err?.message || "ошибка загрузки";
      renderMasterRoomStable(options.focusSelector || "#masterRuntimeEnemySearch");
    });
  }, 0);
}

function getKnownBestiaryEntries() {
  const pushUnique = (target, value) => {
    const list = Array.isArray(value) ? value : Array.isArray(value?.entries) ? value.entries : Array.isArray(value?.items) ? value.items : [];
    list.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const id = getBestiaryEntryId(entry, index);
      if (!target.some((item, itemIndex) => getBestiaryEntryId(item, itemIndex) === id)) target.push(entry);
    });
  };

  const out = [];
  pushUnique(out, MASTER_ROOM_STATE.ui.bestiaryBridgeEntries);
  try { pushUnique(out, window.__dndTraderMasterRoomBestiaryPool); } catch (_) {}
  try { pushUnique(out, window.__masterRoomBestiaryMonsterPool); } catch (_) {}
  try {
    const state = getCodexState?.();
    pushUnique(out, state?.entries || state);
  } catch (_) {}

  [
    window.__appStateBestiary,
    window.__appBestiaryEntries,
    window.__appState?.bestiary,
    window.__appState?.bestiary?.entries,
    window.__appState?.codex,
    window.__appState?.codex?.entries,
    window.__sharedState?.bestiary,
    window.__sharedState?.codex,
  ].forEach((candidate) => pushUnique(out, candidate));

  try {
    const user = getCurrentUser();
    const suffix = user?.id || user?.email || user?.nickname || "guest";
    [
      `dnd_trader_bestiary_${suffix}`,
      `dnd_trader_bestiari_${suffix}`,
      `dnd_trader_codex_${suffix}`,
      "dnd_trader_bestiary",
      "dnd_trader_bestiari",
      "dnd_trader_codex",
    ].forEach((key) => pushUnique(out, tryParseJson(localStorage.getItem(key))));

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) || "";
      const lower = key.toLowerCase();
      if (!lower.includes("bestiary") && !lower.includes("bestiari") && !lower.includes("codex")) continue;
      pushUnique(out, tryParseJson(localStorage.getItem(key)));
      if (out.length > 1000) break;
    }
  } catch (_) {}

  return out;
}

function isProbablyMonsterEntry(entry = {}) {
  const category = displayText(entry.category || entry.type || entry.creature_type, "").toLowerCase();
  const source = displayText(entry.source || entry.source_name || entry.book || "", "").toLowerCase();
  const title = displayText(entry.title || entry.name || entry.label, "").toLowerCase();
  const tags = safeArray(entry.tags).map((tag) => displayText(tag, "").toLowerCase());
  const monsterWords = ["monster", "monsters", "creature", "creatures", "npc", "enemy", "beast", "undead", "humanoid", "монстр", "монстры", "существо", "существа", "враг", "нпс", "зверь", "нежить", "гуманоид"];
  const blockedWords = [
    "spell", "spells", "item", "items", "weapon", "armor", "feat", "background", "class", "race", "mechanic", "mechanics", "rule", "rules", "god", "gods", "deity", "pantheon",
    "заклин", "предмет", "оруж", "брон", "черта", "класс", "раса", "механик", "правил", "бог", "боги", "бож", "пантеон",
  ];
  const hasMonsterWord = [category, source, title, ...tags].some((part) => monsterWords.some((word) => part.includes(word)));
  const hasBlockedWord = [category, source, ...tags].some((part) => blockedWords.some((word) => part.includes(word)));
  if (hasBlockedWord && !hasMonsterWord) return false;
  if (hasMonsterWord) return true;

  const statSources = [entry, entry.stats, entry.statblock, entry.monster_data, entry.creature_data, entry.mechanics].filter(Boolean);
  const hasStatblock = Boolean(entry.statblock || entry.monster_data || entry.creature_data || entry.challenge || entry.cr || entry.challenge_rating);
  const hasCombatStats = statSources.some((sourceObj) => [sourceObj.hp, sourceObj.hit_points, sourceObj.hp_max, sourceObj.ac, sourceObj.armor_class, sourceObj.speed, sourceObj.actions, sourceObj.attacks, sourceObj.senses, sourceObj.challenge, sourceObj.cr]
    .some((value) => value !== undefined && value !== null && value !== ""));
  return hasStatblock || hasCombatStats;
}

function getBestiaryMonsterDedupeKey(entry = {}, index = 0) {
  const summary = buildBestiaryCombatSummary(entry || {});
  return [
    displayText(summary.name || getBestiaryEntryName(entry, `monster_${index}`), "").toLowerCase().replace(/\s+/g, " ").trim(),
    safeNumber(summary.ac, 0),
    safeNumber(summary.hp, 0),
    safeNumber(summary.speed, 0),
    displayText(summary.challenge, "").toLowerCase(),
  ].join("|");
}

function dedupeMonsterEntries(entries = []) {
  const seen = new Set();
  const out = [];
  safeArray(entries).forEach((entry, index) => {
    if (!isProbablyMonsterEntry(entry)) return;
    const key = getBestiaryMonsterDedupeKey(entry, index);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  });
  return out;
}

function getKnownMonsterEntries() {
  return dedupeMonsterEntries(getKnownBestiaryEntries());
}

function stripCombatCloneSuffix(name = "") {
  return displayText(name, "").replace(/\s+#\d+$/u, "").trim();
}

function makeCombatCloneName(table, baseName = "Монстр", sourceId = "") {
  const combat = normalizeCombat(table?.combat, table);
  const base = stripCombatCloneSuffix(baseName) || "Монстр";
  const same = safeArray(combat.entries).filter((entry) => {
    const sameSource = sourceId && String(entry.bestiary_id || entry.source_id || "") === String(sourceId);
    return sameSource || stripCombatCloneSuffix(entry.name).toLowerCase() === base.toLowerCase();
  });
  return same.length ? `${base} #${same.length + 1}` : base;
}

function getBestiaryEntryId(entry = {}, index = 0) {
  return String(entry.id || entry.entry_id || entry.slug || entry.url || entry.title || entry.name || `bestiary_${index}`);
}

function getBestiaryEntryName(entry = {}, fallback = "Монстр") {
  return displayName(entry.title || entry.name || entry.label, fallback);
}

function readNumberLike(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "object") {
    const direct = value.value ?? value.current ?? value.max ?? value.total ?? value.amount ?? value.number ?? value.base ?? value.score ?? value.modifier;
    if (direct !== undefined && direct !== value) return readNumberLike(direct, fallback);
    const nested = value.hp ?? value.hit_points ?? value.ac ?? value.armor_class ?? value.speed ?? value.initiative;
    if (nested !== undefined && nested !== value) return readNumberLike(nested, fallback);
  }
  const text = displayText(value, "");
  const match = text.match(/-?\d+/);
  return match ? safeNumber(match[0], fallback) : fallback;
}

function pickBestiaryValue(entry = {}, paths = [], fallback = "") {
  for (const path of paths) {
    const parts = String(path).split(".").filter(Boolean);
    let cur = entry;
    let ok = true;
    for (const part of parts) {
      if (!cur || typeof cur !== "object" || !(part in cur)) {
        ok = false;
        break;
      }
      cur = cur[part];
    }
    if (ok && cur !== undefined && cur !== null && cur !== "") return cur;
  }
  return fallback;
}

function normalizeBestiaryDice(value = "") {
  return displayText(value, "")
    .replace(/[кКkK](?=\s*\d)/g, "d")
    .replace(/\s+/g, "")
    .replace(/−/g, "-");
}

function normalizeBestiaryDamageType(value = "") {
  const raw = displayText(value, "").toLowerCase();
  const dictionary = [
    ["slashing", ["slashing", "рубящ"]],
    ["piercing", ["piercing", "колющ"]],
    ["bludgeoning", ["bludgeoning", "дробящ"]],
    ["fire", ["fire", "огнен", "огонь"]],
    ["cold", ["cold", "холод"]],
    ["acid", ["acid", "кислот"]],
    ["poison", ["poison", "ядов", "яд"]],
    ["lightning", ["lightning", "электр", "молни"]],
    ["thunder", ["thunder", "звуков", "гром"]],
    ["force", ["force", "силов"]],
    ["necrotic", ["necrotic", "некрот"]],
    ["radiant", ["radiant", "излучен"]],
    ["psychic", ["psychic", "психич"]],
  ];
  return dictionary.find(([, words]) => words.some((word) => raw.includes(word)))?.[0] || displayText(value, "");
}

function extractBestiaryItems(value, limit = 12) {
  const out = [];
  const push = (item) => {
    if (out.length >= limit || item === null || item === undefined || item === "") return;
    if (Array.isArray(item)) {
      item.forEach(push);
      return;
    }
    if (typeof item === "object") {
      if (Array.isArray(item.items)) {
        item.items.forEach(push);
        if (!item.items.length && item.raw) push(item.raw);
        return;
      }
      const title = item.name || item.title || item.label;
      const note = item.summary || item.description || item.text || item.value || item.raw;
      const text = [displayText(title, ""), displayText(note, "")].filter(Boolean).join(" — ");
      if (text) push(text);
      return;
    }
    const text = clampText(item, 160);
    if (text && !out.some((known) => known.toLowerCase() === text.toLowerCase())) out.push(text);
  };
  push(value);
  return out.slice(0, limit);
}

function extractBestiaryList(entry = {}, paths = [], limit = 8) {
  const out = [];
  paths.forEach((path) => {
    extractBestiaryItems(pickBestiaryValue(entry, [path], ""), limit).forEach((item) => {
      if (out.length < limit && !out.some((known) => known.toLowerCase() === item.toLowerCase())) out.push(item);
    });
  });
  return out.slice(0, limit);
}

function isBestiarySiteNoise(item = {}) {
  const name = displayText(item?.name || item?.title || item?.label, "").toLowerCase();
  const text = displayText(item?.text || item?.description || item?.summary, "").toLowerCase();
  const mechanical = Boolean(
    item?.attack && Object.keys(item.attack).length
    || safeArray(item?.damage).length
    || item?.save_dc && Object.keys(item.save_dc).length
    || safeArray(item?.conditions_detected).length
  );
  const haystack = `${name} ${text}`;
  const blocked = [
    "комментар", "авторизуйтесь", "галере", "изображени", "год назад", "месяц назад", "дня назад",
    "боевой потенциал", "встроен в вселенную", "сюжетно", "пользователь", "рейтинг",
  ];
  // Заголовки комментариев/галереи отбрасываем раньше механической эвристики:
  // комментарий может случайно содержать куб или число урона и выглядеть как action.
  if (blocked.some((word) => haystack.includes(word))) return true;
  if (/^\d+\s+(?:час(?:а|ов)?|дн(?:я|ей)?|год|года|лет|месяц|месяца|месяцев)\s+назад$/i.test(name)) return true;
  if (mechanical) return false;
  // В распарсенных actions встречаются имена комментаторов без текста.
  // Для боевого bridge такие строки не являются действиями.
  if (!text && !mechanical) return true;
  return !text && !name;
}

function parseBestiaryAttackBonus(value = "") {
  const text = displayText(value, "").replace(/−/g, "-");
  const match = text.match(/([+-]\s*\d+)\s*(?:к\s*попаданию|to\s*hit|hit)/i) || text.match(/([+-]\s*\d+)/);
  return match ? safeNumber(String(match[1]).replace(/\s+/g, ""), 0) : 0;
}

function parseBestiaryAttackRange(textValue = "") {
  const text = displayText(textValue, "");
  const range = text.match(/(?:дистанци[яи]|range)\s*[:—-]?\s*(\d+)(?:\s*(?:фт\.?|фут(?:ов|а)?|feet|ft))?\s*[/\\]\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft)/i)
    || text.match(/(?:дистанци[яи]|range)\s*[:—-]?\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft)/i);
  const reach = text.match(/(?:досягаемость|reach)\s*[:—-]?\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft)/i);
  return {
    range: range ? `${range[1]}${range[2] ? `/${range[2]}` : ""} ft` : "",
    reach_ft: reach ? safeNumber(reach[1], 5) : 0,
  };
}

function normalizeBestiaryLookupText(value = "") {
  return displayText(value, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"'`]/g, "")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const BESTIARY_NUMBER_WORDS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  один: 1,
  одна: 1,
  одно: 1,
  одну: 1,
  два: 2,
  две: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
};

function parseBestiaryCountWord(value = "", fallback = 0) {
  const text = normalizeBestiaryLookupText(value);
  const digit = text.match(/\b([1-9])\b/);
  if (digit) return safeNumber(digit[1], fallback);
  for (const [word, count] of Object.entries(BESTIARY_NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`, "i").test(text)) return count;
  }
  return fallback;
}

function getBestiaryActionActivation(section = "action") {
  const key = displayText(section, "action").toLowerCase();
  if (key === "bonus_action") return "bonus_action";
  if (key === "reaction") return "reaction";
  if (key === "legendary_action") return "legendary_action";
  if (key === "mythic_action") return "mythic_action";
  if (key === "lair_action") return "lair_action";
  if (key === "trait") return "passive";
  return "action";
}

function shouldMergeBestiarySectionFragment(current = {}, next = {}, section = "action") {
  const currentName = displayText(current?.name || current?.title || current?.label, "");
  const currentText = displayText(current?.text || current?.description || current?.summary, "");
  const nextName = displayText(next?.name || next?.title || next?.label, "");
  const nextText = displayText(next?.text || next?.description || next?.summary, "");
  const currentMechanical = Boolean(
    current?.attack && Object.keys(current.attack).length
    || safeArray(current?.damage).length
    || current?.save_dc && Object.keys(current.save_dc).length
  );
  if (!currentName || currentText || currentMechanical || !nextName) return false;
  if (/мультиатак|multiattack/i.test(currentName)) return false;
  const sectionAllowsStitch = ["legendary_action", "mythic_action", "lair_action", "reaction", "bonus_action"].includes(section);
  const nextLooksLikeSentence = nextName.length >= 28
    || /^(?:одно|одна|один|цель|существо|каждое|все|монстр|дракон|аболет|аликсиан|бакунава)\b/i.test(nextName)
    || /\b(?:совершает|летит|плывет|плывёт|получает|должно|может|становится|телепортируется)\b/i.test(nextName);
  const currentCarriesUsage = /(?:стоит\s*\d+\s*действ|перезаряд|\d+\s*\/\s*(?:день|day)|costs?\s*\d+)/i.test(currentName);
  return Boolean((sectionAllowsStitch && nextLooksLikeSentence) || currentCarriesUsage || (nextText && nextName.length <= 12));
}

function stitchBestiarySectionItems(items = [], section = "action") {
  const source = safeArray(items);
  const out = [];
  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];
    if (next && shouldMergeBestiarySectionFragment(current, next, section)) {
      const nextName = displayText(next?.name || next?.title || next?.label, "");
      const nextText = displayText(next?.text || next?.description || next?.summary, "");
      out.push({
        ...cloneCombatProfileValue(current, {}),
        text: [nextName, nextText].filter(Boolean).join(nextName && nextText ? ". " : ""),
        description: [nextName, nextText].filter(Boolean).join(nextName && nextText ? ". " : ""),
        raw_lines: [
          ...safeArray(current?.raw_lines),
          ...safeArray(next?.raw_lines),
        ],
        attack: Object.keys(current?.attack || {}).length ? current.attack : next.attack,
        damage: safeArray(current?.damage).length ? current.damage : next.damage,
        save_dc: Object.keys(current?.save_dc || {}).length ? current.save_dc : next.save_dc,
        damage_types_detected: [
          ...safeArray(current?.damage_types_detected),
          ...safeArray(next?.damage_types_detected),
        ],
        conditions_detected: [
          ...safeArray(current?.conditions_detected),
          ...safeArray(next?.conditions_detected),
        ],
        __stitched_from_parser_fragments: true,
      });
      index += 1;
      continue;
    }
    out.push(current);
  }
  return out;
}

function findBestiaryDamageTypeNear(text = "", index = 0, detected = [], detectedIndex = 0, usedTypes = []) {
  const after = text.slice(Math.max(0, index), Math.min(text.length, index + 140));
  const before = text.slice(Math.max(0, index - 55), Math.max(0, index));
  const dictionary = [
    ["slashing", /рубящ|slashing/i],
    ["piercing", /колющ|piercing/i],
    ["bludgeoning", /дробящ|bludgeoning/i],
    ["fire", /огнен|огонь|fire/i],
    ["cold", /холод|cold/i],
    ["acid", /кислот|acid/i],
    ["poison", /ядов|ядом|poison/i],
    ["lightning", /электр|молни|lightning/i],
    ["thunder", /звуков|гром|thunder/i],
    ["force", /силов|force/i],
    ["necrotic", /некрот|necrotic/i],
    ["radiant", /излуч|radiant/i],
    ["psychic", /психич|psychic/i],
  ];
  const findNearest = (fragment) => dictionary
    .map(([type, pattern]) => ({ type, index: fragment.search(pattern) }))
    .filter((item) => item.index >= 0)
    .sort((a, b) => a.index - b.index)[0]?.type || "";
  const nearby = findNearest(after) || findNearest(before);
  if (nearby) return nearby;
  const normalizedDetected = safeArray(detected).map((value) => normalizeBestiaryDamageType(value)).filter(Boolean);
  return normalizedDetected.find((type) => !safeArray(usedTypes).includes(type))
    || normalizedDetected[detectedIndex]
    || normalizedDetected[0]
    || "";
}

function parseBestiaryDamageParts(item = {}, textValue = "") {
  const text = displayText(textValue, "");
  const detected = safeArray(item?.damage_types_detected);
  const parts = safeArray(item?.damage).map((part, index) => ({
    average: readNumberLike(part?.avg ?? part?.average, 0),
    dice: normalizeBestiaryDice(part?.dice || part?.roll || ""),
    type: normalizeBestiaryDamageType(part?.type || part?.type_raw || detected[index] || detected[0] || ""),
    source: "parser",
  })).filter((part) => part.dice || part.average || part.type);

  const seen = new Set(parts.map((part) => `${part.average}|${part.dice}|${part.type}`));
  const patterns = [
    /(\d+)\s*\(\s*(\d+\s*[кКdD]\s*\d+(?:\s*[+−-]\s*\d+)?)\s*\)/g,
    /(?:урон\w*\s+)?(\d+)\s*\(\s*(\d+\s*[кКdD]\s*\d+(?:\s*[+−-]\s*\d+)?)\s*\)/gi,
  ];
  patterns.forEach((pattern) => {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const average = safeNumber(match[1], 0);
      const dice = normalizeBestiaryDice(match[2]);
      const type = findBestiaryDamageTypeNear(
        text,
        match.index + match[0].length,
        detected,
        parts.length,
        parts.map((part) => part.type),
      );
      const key = `${average}|${dice}|${type}`;
      if (!seen.has(key)) {
        seen.add(key);
        parts.push({ average, dice, type, source: "text" });
      }
    }
  });
  return parts.slice(0, 8);
}

function parseBestiarySaveContract(item = {}, textValue = "") {
  const text = displayText(textValue, "");
  const direct = item?.save_dc && typeof item.save_dc === "object" ? item.save_dc : {};
  const abilityMap = {
    сил: "str", strength: "str",
    лов: "dex", dexterity: "dex",
    тел: "con", constitution: "con",
    инт: "int", intelligence: "int",
    муд: "wis", wisdom: "wis",
    хар: "cha", charisma: "cha",
  };
  const saveMatch = text.match(/спасбросок\s+([А-Яа-яA-Za-z]+)(?:\s+со?)?\s*Сл\s*(\d+)/i)
    || text.match(/(?:saving throw|save)\s*\(?([A-Za-z]+)?\)?\s*(?:DC)?\s*(\d+)/i)
    || text.match(/Сл\s*(\d+)/i);
  const directDc = readNumberLike(direct.dc ?? direct.value, 0);
  const matchedDc = saveMatch ? safeNumber(saveMatch[2] || saveMatch[1], 0) : 0;
  const abilityRaw = displayText(direct.ability || direct.ability_ru || (saveMatch && saveMatch.length > 2 ? saveMatch[1] : ""), "").toLowerCase();
  const ability = displayText(direct.ability, "") || Object.entries(abilityMap).find(([prefix]) => abilityRaw.startsWith(prefix))?.[1] || "";
  const dc = directDc || matchedDc;
  if (!dc) return null;
  return {
    dc,
    ability,
    ability_label: displayText(direct.ability_ru, abilityRaw),
    half_on_success: /(?:половин|вдвое меньше|half as much)/i.test(text),
    negates_on_success: /(?:при успехе[^.!?]{0,90}(?:не |ничего|избегает)|on a success[^.!?]{0,90}(?:no |isn.t))/i.test(text),
    repeat: /(?:повторять спасбросок|repeat the saving throw)/i.test(text),
  };
}

function parseBestiaryUsageContract(nameValue = "", textValue = "", section = "action", actionId = "") {
  const combined = `${displayText(nameValue, "")} ${displayText(textValue, "")}`.replace(/−/g, "-");
  const recharge = combined.match(/(?:перезарядка|recharge)\s*([1-6])(?:\s*[–—-]\s*([1-6]))?/i);
  const perDay = combined.match(/(\d+)\s*\/\s*(?:день|day)/i)
    || combined.match(/(\d+)\s+раз(?:а)?\s+в\s+день/i);
  const legendaryCost = combined.match(/стоит\s*(\d+)\s*действ/i)
    || combined.match(/costs?\s*(\d+)\s*actions?/i);
  const activation = getBestiaryActionActivation(section);
  if (recharge) {
    const min = safeNumber(recharge[1], 6);
    const max = safeNumber(recharge[2] || recharge[1], min);
    return {
      kind: "recharge",
      resource_id: `${actionId || "monster-action"}:recharge`,
      current: 1,
      max: 1,
      ready: true,
      recharge_min: Math.min(min, max),
      recharge_max: Math.max(min, max),
      recharge_roll: "1d6",
      reset: "turn_start_roll",
      legendary_cost: activation === "legendary_action" ? Math.max(1, safeNumber(legendaryCost?.[1], 1)) : 0,
    };
  }
  if (perDay) {
    const max = Math.max(1, safeNumber(perDay[1], 1));
    return {
      kind: "charges",
      resource_id: `${actionId || "monster-action"}:charges`,
      current: max,
      max,
      ready: true,
      reset: "long_rest",
      legendary_cost: activation === "legendary_action" ? Math.max(1, safeNumber(legendaryCost?.[1], 1)) : 0,
    };
  }
  if (activation === "legendary_action") {
    return {
      kind: "legendary_points",
      resource_id: "legendary-action-points",
      current: null,
      max: null,
      ready: true,
      reset: "turn_start",
      legendary_cost: Math.max(1, safeNumber(legendaryCost?.[1], 1)),
    };
  }
  return {
    kind: "unlimited",
    resource_id: "",
    current: null,
    max: null,
    ready: true,
    reset: "none",
    legendary_cost: 0,
  };
}

function parseBestiaryDuration(textValue = "") {
  const text = displayText(textValue, "");
  const minute = text.match(/(?:на|в течение)\s*(\d+)\s*минут/i);
  const round = text.match(/(?:на|в течение)\s*(\d+)\s*раунд/i);
  if (minute) return { kind: "minutes", value: safeNumber(minute[1], 1), raw: minute[0] };
  if (round) return { kind: "rounds", value: safeNumber(round[1], 1), raw: round[0] };
  if (/до конца (?:своего |следующего )?хода/i.test(text)) return { kind: "until_turn_end", value: 1, raw: "до конца хода" };
  if (/до начала (?:своего |следующего )?хода/i.test(text)) return { kind: "until_turn_start", value: 1, raw: "до начала хода" };
  if (/пока[^.!?]{0,80}|until/i.test(text)) return { kind: "conditional", value: null, raw: "условная длительность" };
  return null;
}

function parseBestiaryTargetingContract(textValue = "", parsedRange = {}) {
  const text = displayText(textValue, "");
  const normalized = text.toLowerCase().replace(/ё/g, "е");
  const within = normalized.match(/в пределах\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?)/i);
  const targetCountMatch = normalized.match(/\b(одно|одна|один|одну|два|две|три|четыре|пять|шесть|\d+)\s+(?:существ|цели|цель|гуманоид)/i);
  const sphere = normalized.match(/сфер\w*\s+радиусом\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?)/i)
    || normalized.match(/радиусом\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?)/i);
  const cone = normalized.match(/(\d+)[-\s]*(?:футов|футовый|фт\.?)\s+конус/i);
  const line = normalized.match(/лини\w*\s+длиной\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?)(?:\s+и\s+шириной\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?))?/i);
  const cube = normalized.match(/куб\w*\s+(?:с длиной ребра\s*)?(\d+)\s*(?:фт\.?|фут(?:ов|а)?)/i);
  const isEveryCreature = /(?:каждое|все)\s+существ/i.test(normalized);
  const targetCount = targetCountMatch ? parseBestiaryCountWord(targetCountMatch[1], 1) : isEveryCreature ? 0 : /одна цель|one target/i.test(normalized) ? 1 : 0;
  let area = null;
  if (cone) area = { shape: "cone", length_ft: safeNumber(cone[1], 0) };
  else if (line) area = { shape: "line", length_ft: safeNumber(line[1], 0), width_ft: safeNumber(line[2], 5) };
  else if (cube) area = { shape: "cube", size_ft: safeNumber(cube[1], 0) };
  else if (sphere) area = { shape: "sphere", radius_ft: safeNumber(sphere[1], 0) };
  else if (isEveryCreature && within) area = { shape: "self_radius", radius_ft: safeNumber(within[1], 0) };
  const rangeText = displayText(parsedRange?.range, "");
  const rangeFt = safeNumber(rangeText.match(/\d+/)?.[0] || within?.[1], 0);
  return {
    target_count: targetCount,
    target_kind: /предмет|object/i.test(normalized) ? "object" : /точк|point/i.test(normalized) ? "point" : "creature",
    range_ft: rangeFt,
    range_long_ft: safeNumber(rangeText.match(/\/(\d+)/)?.[1], 0),
    reach_ft: safeNumber(parsedRange?.reach_ft, 0),
    requires_sight: /(?:которое|которую|которых)\s+[^.!?]{0,60}видит|can see/i.test(normalized),
    requires_hearing: /может услышать|can hear/i.test(normalized),
    area,
  };
}

function classifyBestiaryActionContract({ name = "", text = "", hasAttack = false, save = null, damageParts = [], section = "action", targeting = null, usage = null } = {}) {
  const combined = `${name} ${text}`.toLowerCase().replace(/ё/g, "е");
  const isMultiattack = /мультиатак|multiattack/i.test(combined);
  const activation = getBestiaryActionActivation(section);
  const isSpellcasting = /использование заклинаний|spellcasting/i.test(combined);
  const actionKind = isMultiattack
    ? "multiattack"
    : hasAttack
      ? "attack"
      : save
        ? "save"
        : isSpellcasting
          ? "spellcasting"
          : activation === "passive"
            ? "passive"
            : "utility";
  const complex = Boolean(
    isMultiattack
    || save
    || safeArray(damageParts).length > 1
    || targeting?.area
    || safeArray(targeting?.conditions).length
    || usage?.kind === "recharge"
    || usage?.kind === "charges"
    || activation === "legendary_action"
    || activation === "lair_action"
    || activation === "mythic_action"
    || /(?:схвачен|опутан|очарован|ошелом|парализ|телепорт|призывает|восстанавливает хиты|поглощает|заменить)/i.test(combined)
  );
  const automation = actionKind === "passive" || actionKind === "spellcasting"
    ? "card"
    : complex
      ? "gm_confirm"
      : hasAttack && safeArray(damageParts).length
        ? "auto"
        : "gm_confirm";
  return { action_kind: actionKind, activation, automation };
}

function normalizeBestiaryAction(item = {}, index = 0, section = "action") {
  if (!item || typeof item !== "object" || isBestiarySiteNoise(item)) return null;
  const name = displayName(item.name || item.title || item.label, `${section} ${index + 1}`);
  const text = displayText(item.text || item.description || item.summary || safeArray(item.raw_lines).join(" "), "");
  const attackRaw = displayText(item.attack?.raw || item.attack?.text || item.attack, "");
  const combined = `${attackRaw} ${text}`.trim();
  const id = displayText(item.id || item.slug, `${section}-${index}`);
  const damageParts = parseBestiaryDamageParts(item, combined);
  const parsedRange = parseBestiaryAttackRange(combined);
  const attackBonus = parseBestiaryAttackBonus(combined);
  const attackKind = displayText(item.attack?.kind || item.attack_type, "");
  const hasMelee = /рукопаш|melee/i.test(`${attackKind} ${combined}`);
  const hasRanged = /дальн|ranged/i.test(`${attackKind} ${combined}`);
  const attackType = hasMelee && hasRanged ? "melee_or_ranged" : hasRanged ? "ranged" : "melee";
  const primaryDamage = damageParts[0] || {};
  const hasAttack = Boolean(attackRaw || attackBonus || /(?:рукопашная|дальнобойная|melee|ranged)\s+атака|weapon attack/i.test(combined));
  const save = parseBestiarySaveContract(item, combined);
  const usage = parseBestiaryUsageContract(name, text, section, id);
  const targeting = parseBestiaryTargetingContract(combined, parsedRange);
  const duration = parseBestiaryDuration(combined);
  const conditions = [...new Set(safeArray(item.conditions_detected).map((value) => displayText(value, "")).filter(Boolean))];
  const classification = classifyBestiaryActionContract({
    name,
    text,
    hasAttack,
    save,
    damageParts,
    section,
    targeting: { ...targeting, conditions },
    usage,
  });
  return {
    id,
    name,
    text,
    description: text,
    source_text: text,
    section,
    activation: classification.activation,
    action_kind: classification.action_kind,
    automation: classification.automation,
    attack_bonus: attackBonus,
    damage_dice: primaryDamage.dice || "",
    damage_type: primaryDamage.type || "",
    damage: damageParts,
    damage_parts: damageParts,
    range: parsedRange.range,
    reach_ft: parsedRange.reach_ft || (attackType !== "ranged" && hasAttack ? 5 : 0),
    attack_type: attackType,
    catchable_projectile: typeof item.catchable_projectile === "boolean" ? item.catchable_projectile : null,
    save_dc: save ? { dc: save.dc, ability: save.ability, ability_ru: save.ability_label } : {},
    save,
    targeting,
    duration,
    usage,
    resource_id: usage.resource_id,
    legendary_cost: usage.legendary_cost || 0,
    conditions,
    has_attack: hasAttack,
    parser_stitched: Boolean(item.__stitched_from_parser_fragments),
    raw: item,
  };
}

function normalizeBestiaryActionSection(entry = {}, key = "actions", section = "action", limit = 20) {
  return stitchBestiarySectionItems(entry?.[key], section)
    .map((item, index) => normalizeBestiaryAction(item, index, section))
    .filter(Boolean)
    .slice(0, limit);
}

function normalizeBestiaryAbilities(statblock = {}) {
  const source = statblock?.abilities && typeof statblock.abilities === "object" ? statblock.abilities : {};
  const scores = {};
  const modifiers = {};
  ["str", "dex", "con", "int", "wis", "cha"].forEach((key) => {
    const value = source[key];
    scores[key] = readNumberLike(value?.score ?? value, 10);
    modifiers[key] = readNumberLike(value?.modifier, Math.floor((scores[key] - 10) / 2));
  });
  return { scores, modifiers, raw: cloneCombatProfileValue(source, {}) };
}

function parseBestiaryMovementModes(value = "") {
  const raw = displayText(value, "");
  const out = { raw, walk: 0, fly: 0, swim: 0, climb: 0, burrow: 0, hover: /парит|hover/i.test(raw) };
  const patterns = [
    ["fly", /(?:летая|пол[её]т|fly)\s*(\d+)/i],
    ["swim", /(?:плавая|плавание|swim)\s*(\d+)/i],
    ["climb", /(?:лазая|карабкаясь|climb)\s*(\d+)/i],
    ["burrow", /(?:копая|рыть[её]|burrow)\s*(\d+)/i],
  ];
  patterns.forEach(([key, pattern]) => {
    const match = raw.match(pattern);
    if (match) out[key] = safeNumber(match[1], 0);
  });
  const first = raw.match(/(^|,|;)\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft)/i);
  out.walk = first ? safeNumber(first[2], 0) : readNumberLike(raw, 0);
  return out;
}

function parseBestiarySenseContract(value = "") {
  const raw = extractBestiaryItems(value, 12).join(", ") || displayText(value, "");
  // В двуязычных выражениях число может оказаться не в первой группе.
  const read = (pattern) => {
    const match = raw.match(pattern);
    if (!match) return 0;
    const captured = match.slice(1).find((item) => item !== undefined && item !== "");
    return safeNumber(captured, 0);
  };
  return {
    raw,
    darkvision_ft: read(/т[её]мное зрение\s*(\d+)|darkvision\s*(\d+)/i) || read(/darkvision[^\d]*(\d+)/i),
    blindsight_ft: read(/слепое зрение\s*(\d+)|blindsight\s*(\d+)/i) || read(/blindsight[^\d]*(\d+)/i),
    truesight_ft: read(/истинное зрение\s*(\d+)|truesight\s*(\d+)/i) || read(/truesight[^\d]*(\d+)/i),
    tremorsense_ft: read(/чувство вибрации\s*(\d+)|tremorsense\s*(\d+)/i) || read(/tremorsense[^\d]*(\d+)/i),
    passive_perception: read(/пассивн\w*\s+восприят\w*\s*(\d+)|passive perception\s*(\d+)/i) || read(/passive perception[^\d]*(\d+)/i),
  };
}

function compileBestiaryDefenseEntries(value, limit = 16) {
  const dictionaryCandidates = [
    ["slashing", /рубящ|slashing/i], ["piercing", /колющ|piercing/i], ["bludgeoning", /дробящ|bludgeoning/i],
    ["fire", /огн|огонь|fire/i], ["cold", /холод|cold/i], ["acid", /кислот|acid/i], ["poison", /яд|poison/i],
    ["lightning", /молни|электр|lightning/i], ["thunder", /гром|звуков|thunder/i], ["force", /силов|force/i],
    ["necrotic", /некрот|necrotic/i], ["radiant", /излуч|radiant/i], ["psychic", /психич|psychic/i],
  ];
  return extractBestiaryItems(value, limit).map((raw) => {
    const text = displayText(raw, "");
    // Одна строка часто содержит сразу «дробящий, колющий и рубящий» — собираем все типы, а не первый найденный.
    const types = dictionaryCandidates
      .filter(([, pattern]) => pattern.test(text))
      .map(([type]) => type);
    return {
      raw: text,
      damage_types: [...new Set(types)],
      nonmagical_only: /немагическ|nonmagical/i.test(text),
      magical_only: /магическ|magical/i.test(text) && !/немагическ|nonmagical/i.test(text),
      silvered_exception: /серебр|silvered/i.test(text),
      adamantine_exception: /адамант|adamantine/i.test(text),
    };
  });
}

function makeBestiaryNameStem(value = "") {
  return normalizeBestiaryLookupText(value)
    .split(" ")
    .filter((part) => part.length >= 3 && !["атака", "удар", "оружием", "action"].includes(part))
    .map((part) => part.slice(0, Math.min(5, part.length)))
    .join(" ");
}

function bestiaryTextMentionsAction(textValue = "", action = {}) {
  const text = normalizeBestiaryLookupText(textValue);
  const stems = makeBestiaryNameStem(action?.name).split(" ").filter(Boolean);
  return Boolean(stems.length && stems.every((stem) => text.includes(stem)));
}

function compileBestiaryMultiattackProfiles(actions = []) {
  const source = safeArray(actions);
  const attackOptions = source.filter((action) => action && action.action_kind !== "multiattack" && action.has_attack);
  return source.filter((action) => action?.action_kind === "multiattack").map((action) => {
    const text = `${action.name} ${action.text}`;
    const countMatch = normalizeBestiaryLookupText(text).match(/(?:совершает|делает|makes?)\s+([^\s,.!?:;]+)\s+(?:атак|attacks?)/i)
      || normalizeBestiaryLookupText(text).match(/\b([^\s,.!?:;]+)\s+(?:атаки|атак|attacks?)\b/i);
    const count = Math.max(2, parseBestiaryCountWord(countMatch?.[1] || "", 2));
    const mentioned = attackOptions.filter((candidate) => bestiaryTextMentionsAction(text, candidate));
    const hasChoice = /\bили\b|\bor\b/i.test(text);
    let mode = "manual";
    let sequence = [];
    let options = [];
    if (mentioned.length === 1) {
      mode = "fixed";
      sequence = [{ action_id: mentioned[0].id, action_name: mentioned[0].name, count }];
    } else if (mentioned.length > 1 && hasChoice) {
      mode = "choice";
      options = mentioned.map((candidate) => ({ action_id: candidate.id, action_name: candidate.name, count }));
    } else if (mentioned.length > 1 && mentioned.length === count) {
      mode = "fixed";
      sequence = mentioned.map((candidate) => ({ action_id: candidate.id, action_name: candidate.name, count: 1 }));
    } else if (mentioned.length > 1) {
      mode = "mixed";
      options = mentioned.map((candidate) => ({ action_id: candidate.id, action_name: candidate.name, count: 1 }));
    }
    const replacementText = text.match(/заменить\s+одну[^.!?]{0,160}/i)?.[0] || "";
    const replacements = replacementText
      ? source.filter((candidate) => candidate.id !== action.id && bestiaryTextMentionsAction(replacementText, candidate))
        .map((candidate) => ({ action_id: candidate.id, action_name: candidate.name, replaces: 1 }))
      : [];
    return {
      id: `${action.id}:profile`,
      action_id: action.id,
      name: action.name,
      count,
      mode,
      sequence,
      options,
      replacements,
      source_text: action.text,
      automation: mode === "fixed" && !replacements.length ? "auto" : "gm_confirm",
    };
  });
}

function compileBestiaryMonsterResources(allSections = {}, multiattacks = []) {
  const resources = [];
  const seen = new Set();
  const push = (resource) => {
    if (!resource?.id || seen.has(resource.id)) return;
    seen.add(resource.id);
    resources.push(resource);
  };
  const sections = Object.values(allSections).flatMap((items) => safeArray(items));
  sections.forEach((action) => {
    const usage = action?.usage || {};
    if (usage.kind === "recharge") {
      push({
        id: usage.resource_id,
        name: action.name,
        kind: "recharge",
        current: usage.current,
        max: usage.max,
        ready: usage.ready,
        recharge_min: usage.recharge_min,
        recharge_max: usage.recharge_max,
        recharge_roll: usage.recharge_roll,
        reset: usage.reset,
        action_id: action.id,
      });
    } else if (usage.kind === "charges") {
      push({
        id: usage.resource_id,
        name: action.name,
        kind: "charges",
        current: usage.current,
        max: usage.max,
        ready: usage.ready,
        reset: usage.reset,
        action_id: action.id,
      });
    }
  });
  const legendaryActions = safeArray(allSections.legendary_actions);
  if (legendaryActions.length) {
    push({
      id: "legendary-action-points",
      name: "Легендарные действия",
      kind: "legendary_points",
      current: 3,
      max: 3,
      reset: "turn_start",
      inferred: true,
      source: "5e-default",
      costs: Object.fromEntries(legendaryActions.map((action) => [action.id, Math.max(1, safeNumber(action.legendary_cost, 1))])),
    });
  }
  if (safeArray(allSections.lair_actions).length) {
    push({
      id: "lair-action-turn",
      name: "Действие логова",
      kind: "lair_action",
      current: 1,
      max: 1,
      reset: "round",
      initiative: 20,
    });
  }
  if (safeArray(multiattacks).length) {
    push({
      id: "multiattack-profile",
      name: "Мультиатака",
      kind: "sequence",
      current: 1,
      max: 1,
      reset: "turn_start",
    });
  }
  return resources;
}

function buildBestiaryCombatReadiness(entry = {}, core = {}, sections = {}, multiattacks = [], resources = []) {
  const blockers = [];
  const warnings = [];
  if (!core.hp || core.hp <= 0) blockers.push("Не удалось прочитать максимальные хиты");
  if (!core.ac || core.ac <= 0) blockers.push("Не удалось прочитать КД");
  if (!safeArray(sections.actions).length && !safeArray(sections.traits).length) warnings.push("Нет распознанных действий или особенностей");
  safeArray(multiattacks).forEach((profile) => {
    if (profile.mode === "manual") warnings.push(`Мультиатака «${profile.name}» не связана с конкретными атаками`);
    else if (profile.automation !== "auto") warnings.push(`Мультиатака «${profile.name}» требует выбора GM`);
  });
  Object.values(sections).flatMap((items) => safeArray(items)).forEach((action) => {
    if (action.parser_stitched) warnings.push(`Склеен фрагмент парсера: ${action.name}`);
    if (action.automation === "card" && action.activation !== "passive") warnings.push(`Карточка без автоматизации: ${action.name}`);
    if (action.has_attack && !action.damage_dice && !safeArray(action.damage_parts).length) warnings.push(`У атаки «${action.name}» не распознан урон`);
  });
  const review = entry?.review && typeof entry.review === "object" ? entry.review : {};
  safeArray(review.flags).forEach((flag) => warnings.push(`Parser review: ${flag}`));
  const uniqueWarnings = [...new Set(warnings)].slice(0, 30);
  return {
    status: blockers.length ? "blocked" : uniqueWarnings.length ? "gm_confirm" : "ready",
    ready_for_combat: !blockers.length,
    blockers,
    warnings: uniqueWarnings,
    parser_needs_review: Boolean(review.needs_review),
    parser_priority: displayText(review.priority, ""),
    resource_count: safeArray(resources).length,
  };
}

function buildBestiaryCombatSummary(entry = {}) {
  const statblock = entry?.statblock || entry?.stats || entry?.monster_data || entry?.creature_data || entry?.mechanics || {};
  const sizeMeta = statblock?.size_type_alignment || {};
  const hpRaw = pickBestiaryValue(entry, ["statblock.hit_points", "hit_points", "hp", "hp_max", "stats.hit_points", "stats.hp", "monster_data.hit_points", "monster_data.hp"], statblock.hit_points || statblock.hp || "");
  const acRaw = pickBestiaryValue(entry, ["statblock.armor_class", "armor_class", "ac", "stats.armor_class", "stats.ac", "monster_data.armor_class", "monster_data.ac"], statblock.armor_class || statblock.ac || "");
  const speedRaw = pickBestiaryValue(entry, ["statblock.speed", "speed", "movement", "stats.speed", "monster_data.speed"], statblock.speed || "");
  const abilities = normalizeBestiaryAbilities(statblock);
  const explicitInitiative = pickBestiaryValue(entry, ["initiative", "stats.initiative", "statblock.initiative"], "");
  const challengeRaw = pickBestiaryValue(entry, ["statblock.challenge.value", "statblock.challenge.raw", "challenge.value", "challenge.raw", "challenge", "cr", "challenge_rating"], "");

  const sections = {
    actions: normalizeBestiaryActionSection(entry, "actions", "action", 32),
    bonus_actions: normalizeBestiaryActionSection(entry, "bonus_actions", "bonus_action", 20),
    reactions: normalizeBestiaryActionSection(entry, "reactions", "reaction", 20),
    legendary_actions: normalizeBestiaryActionSection(entry, "legendary_actions", "legendary_action", 20),
    mythic_actions: normalizeBestiaryActionSection(entry, "mythic_actions", "mythic_action", 20),
    lair_actions: normalizeBestiaryActionSection(entry, "lair_actions", "lair_action", 24),
    traits: stitchBestiarySectionItems(entry?.traits, "trait")
      .map((item, index) => normalizeBestiaryAction(item, index, "trait"))
      .filter(Boolean)
      .slice(0, 40),
  };
  const multiattacks = compileBestiaryMultiattackProfiles(sections.actions);
  const multiByActionId = new Map(multiattacks.map((profile) => [profile.action_id, profile]));
  sections.actions = sections.actions.map((action) => multiByActionId.has(action.id)
    ? { ...action, multiattack_profile: multiByActionId.get(action.id), automation: multiByActionId.get(action.id).automation }
    : action);
  const attacks = sections.actions.filter((item) => item.has_attack && item.action_kind !== "multiattack" && (item.damage_dice || item.attack_bonus || item.save));
  const movement = parseBestiaryMovementModes(speedRaw);
  const senseContract = parseBestiarySenseContract(statblock?.senses || entry?.senses);
  const rawSenses = extractBestiaryItems(statblock?.senses || entry?.senses, 8);
  const saves = extractBestiaryItems(statblock?.saving_throws || entry?.saving_throws || entry?.saves, 12);
  const skills = extractBestiaryItems(statblock?.skills || entry?.skills, 16);
  const vulnerabilities = extractBestiaryItems(statblock?.damage_vulnerabilities, 20);
  const resistances = extractBestiaryItems(statblock?.damage_resistances, 20);
  const immunities = extractBestiaryItems(statblock?.damage_immunities, 20);
  const conditionImmunities = extractBestiaryItems(statblock?.condition_immunities, 20);
  const defenseContract = {
    vulnerabilities: compileBestiaryDefenseEntries(statblock?.damage_vulnerabilities, 20),
    resistances: compileBestiaryDefenseEntries(statblock?.damage_resistances, 20),
    immunities: compileBestiaryDefenseEntries(statblock?.damage_immunities, 20),
    condition_immunities: conditionImmunities,
  };
  const resources = compileBestiaryMonsterResources(sections, multiattacks);
  const hpFormulaMatch = displayText(hpRaw, "").match(/\(([^)]+[кКdD]\d+[^)]*)\)/);
  const core = {
    hp: Math.max(1, readNumberLike(hpRaw, 10)),
    hp_formula: hpFormulaMatch ? normalizeBestiaryDice(hpFormulaMatch[1]) : "",
    ac: Math.max(0, readNumberLike(acRaw, 10)),
    ac_raw: displayText(acRaw, ""),
    movement,
    initiative: explicitInitiative !== "" ? readNumberLike(explicitInitiative, 0) : safeNumber(abilities.modifiers.dex, 0),
    proficiency_bonus: readNumberLike(statblock?.proficiency_bonus, 0),
  };
  const readiness = buildBestiaryCombatReadiness(entry, core, sections, multiattacks, resources);
  const maxMultiattack = Math.max(1, ...multiattacks.map((profile) => safeNumber(profile.count, 1)));
  const source = displayText(entry.source || entry.source_name || entry.source_title || entry.book || entry.category, "Бестиарий");
  const sourceUrl = displayText(entry.source_url || entry.url, "");
  const compiled = {
    schema: "dnd-trader.bestiary-combat-contract",
    version: 1,
    identity: {
      id: getBestiaryEntryId(entry),
      name: getBestiaryEntryName(entry),
      type: displayText(sizeMeta.type || entry.creature_type || entry.category || statblock.type, ""),
      size: displayText(sizeMeta.size || entry.size || statblock.size, ""),
      alignment: displayText(sizeMeta.alignment || entry.alignment || statblock.alignment, ""),
      challenge_rating: displayText(challengeRaw, "").match(/^\s*([^\s(]+)/)?.[1] || displayText(challengeRaw, ""),
      source,
      source_url: sourceUrl,
    },
    core,
    abilities: abilities.scores,
    ability_modifiers: abilities.modifiers,
    saves,
    skills,
    senses: senseContract,
    defenses: defenseContract,
    sections,
    attacks,
    multiattacks,
    resources,
    readiness,
    parser_review: cloneCombatProfileValue(entry?.review, {}),
  };
  return {
    id: compiled.identity.id,
    name: compiled.identity.name,
    type: compiled.identity.type,
    size: compiled.identity.size,
    alignment: compiled.identity.alignment,
    hp: core.hp,
    hp_raw: displayText(hpRaw, ""),
    hp_formula: core.hp_formula,
    ac: core.ac,
    ac_raw: core.ac_raw,
    speed: movement.walk,
    speed_raw: displayText(speedRaw, ""),
    movement,
    initiative: core.initiative,
    challenge: compiled.identity.challenge_rating,
    proficiency_bonus: core.proficiency_bonus,
    abilities: abilities.scores,
    ability_modifiers: abilities.modifiers,
    senses: rawSenses,
    senses_contract: senseContract,
    attacks,
    actions: sections.actions,
    bonus_actions: sections.bonus_actions,
    reactions: sections.reactions,
    legendary_actions: sections.legendary_actions,
    mythic_actions: sections.mythic_actions,
    lair_actions: sections.lair_actions,
    traits: sections.traits,
    features: sections.traits,
    saves,
    skills,
    resistances,
    vulnerabilities,
    immunities,
    condition_immunities: conditionImmunities,
    defenses_contract: defenseContract,
    multiattacks,
    multiattack_count: maxMultiattack,
    attacks_per_action: maxMultiattack,
    resources,
    source,
    source_url: sourceUrl,
    needs_review: readiness.status !== "ready",
    review_flags: readiness.warnings,
    readiness,
    compiled,
    bestiary_contract_version: 1,
  };
}


function renderBestiaryChip(label, value = "") {
  const renderedValue = value && typeof value === "object"
    ? displayText(value.name || value.title || value.label || value.raw || value.text, "")
    : displayText(value, "");
  const text = renderedValue ? `${label}: ${renderedValue}` : label;
  return `<span class="master-runtime-bestiary-chip">${escapeHtml(text)}</span>`;
}

function renderBestiaryMonsterSummary(entry) {
  if (!entry) {
    return `
      <section class="master-runtime-bestiary-summary master-runtime-empty">
        <div class="master-runtime-bestiary-summary-head">
          <div><h4>Монстр не выбран</h4><small>Открой Бестиарий или выбери запись из списка.</small></div>
        </div>
        <div class="master-runtime-bestiary-summary-actions">
          <button class="btn" type="button" data-master-runtime-action="open-bestiary">Открыть Бестиарий</button>
        </div>
      </section>
    `;
  }
  const summary = buildBestiaryCombatSummary(entry);
  const meta = [summary.size, summary.type, summary.alignment, summary.challenge ? `CR ${summary.challenge}` : ""].filter(Boolean).join(" • ");
  const chips = [
    ...summary.multiattacks.slice(0, 2).map((item) => renderBestiaryChip("Мультиатака", `${item.count} • ${item.mode}`)),
    ...summary.attacks.slice(0, 4).map((item) => renderBestiaryChip("Атака", item)),
    ...summary.reactions.slice(0, 2).map((item) => renderBestiaryChip("Реакция", item)),
    ...summary.legendary_actions.slice(0, 2).map((item) => renderBestiaryChip(`Легендарное ${item.legendary_cost || 1}`, item)),
    ...summary.traits.slice(0, 3).map((item) => renderBestiaryChip("Особенность", item)),
    ...summary.senses.slice(0, 2).map((item) => renderBestiaryChip("Чувства", item)),
  ];
  const readinessLabel = summary.readiness.status === "blocked"
    ? `Блокировано: ${summary.readiness.blockers[0] || "неполный statblock"}`
    : summary.readiness.status === "gm_confirm"
      ? `GM-проверка: ${summary.readiness.warnings.length} замечаний`
      : "Контракт готов";
  return `
    <section class="master-runtime-bestiary-summary" data-master-runtime-bestiary-summary="${escapeHtml(summary.id)}">
      <div class="master-runtime-bestiary-summary-head">
        <div>
          <h4>${escapeHtml(summary.name)}</h4>
          <small>${escapeHtml(meta || summary.source || "Бестиарий")}</small>
        </div>
        <small>${escapeHtml(readinessLabel)}</small>
      </div>
      <div class="master-runtime-bestiary-stat-grid">
        <div class="master-runtime-bestiary-stat"><small>КД</small><strong>${escapeHtml(String(summary.ac || "—"))}</strong></div>
        <div class="master-runtime-bestiary-stat"><small>HP</small><strong>${escapeHtml(String(summary.hp || "—"))}</strong></div>
        <div class="master-runtime-bestiary-stat"><small>Скорость</small><strong>${escapeHtml(summary.speed ? `${summary.speed} фт.` : "—")}</strong></div>
        <div class="master-runtime-bestiary-stat"><small>Инициатива</small><strong>${escapeHtml(summary.initiative ? `+${summary.initiative}` : "+0")}</strong></div>
      </div>
      <div class="master-runtime-bestiary-chips">
        ${chips.length ? chips.join("") : renderBestiaryChip("Механика не распознана — смотри полную карточку")}
      </div>
      <p class="master-runtime-bestiary-review-note">Контракт: ${escapeHtml(String(summary.actions.length))} действий, ${escapeHtml(String(summary.reactions.length))} реакций, ${escapeHtml(String(summary.legendary_actions.length))} легендарных, ${escapeHtml(String(summary.resources.length))} ресурсов. Сложные эффекты помечены для подтверждения GM.</p>
      <div class="master-runtime-bestiary-summary-actions">
        <button class="btn btn-primary" type="button" data-master-runtime-action="add-selected-enemy">Добавить в бой</button>
        <button class="btn" type="button" data-master-runtime-action="open-bestiary">Открыть полную карточку</button>
      </div>
    </section>
  `;
}

function renderMonsterOptions(items, selectedId = "", placeholder = "Выбрать монстра") {
  const opts = [`<option value="">${escapeHtml(placeholder)}</option>`];
  safeArray(items).forEach((item, index) => {
    const id = getBestiaryEntryId(item, index);
    const label = getBestiaryEntryName(item, id || placeholder);
    opts.push(`<option value="${escapeHtml(id)}" ${String(id) === String(selectedId) ? "selected" : ""}>${escapeHtml(label)}</option>`);
  });
  return opts.join("");
}


function renderMonsterCards(items = [], selectedId = "") {
  const list = safeArray(items).slice(0, MASTER_ROOM_BESTIARY_CARD_LIMIT);
  if (!list.length) {
    return `
      <div class="master-runtime-bestiary-card-list empty">
        <div class="master-runtime-empty">Пул монстров не найден. Открой Бестиарий или добавь вручную — тут нужен экспорт/массив statblock'ов.</div>
      </div>
    `;
  }
  return `
    <div class="master-runtime-bestiary-card-list">
      ${list.map((entry, index) => {
        const id = getBestiaryEntryId(entry, index);
        const summary = buildBestiaryCombatSummary(entry);
        const active = String(id) === String(selectedId);
        return `
          <button class="master-runtime-bestiary-card ${active ? "active" : ""}" type="button" data-master-runtime-action="select-bestiary-monster" data-bestiary-id="${escapeHtml(id)}">
            <strong>${escapeHtml(summary.name || `Монстр ${index + 1}`)}</strong>
            <small>КД ${escapeHtml(String(summary.ac || "—"))} • HP ${escapeHtml(String(summary.hp || "—"))} • ${escapeHtml(summary.speed ? `${summary.speed} фт.` : "скорость —")}</small>
            <em>${escapeHtml([summary.size, summary.type, summary.challenge ? `CR ${summary.challenge}` : ""].filter(Boolean).join(" • ") || "statblock")}</em>
          </button>
        `;
      }).join("")}
    </div>
  `;
}

function filterMonsterEntries(monsters = []) {
  const query = displayText(MASTER_ROOM_STATE.ui.bestiaryMonsterSearch, "").toLowerCase();
  if (!query) return safeArray(monsters);
  return safeArray(monsters).filter((entry, index) => {
    const haystack = [
      getBestiaryEntryId(entry, index),
      getBestiaryEntryName(entry, ""),
      displayText(entry.category || entry.type || entry.creature_type, ""),
      displayText(entry.en_name || entry.english_name || "", ""),
      displayText(entry.subtitle || entry.summary || "", ""),
      displayText(entry.source || entry.source_name || entry.source_code, ""),
      ...safeArray(entry.tags).map((tag) => displayText(tag, "")),
    ].join(" ").toLowerCase();
    return haystack.includes(query);
  });
}


function getBestiaryMonsterSelection() {
  const allMonsters = getKnownMonsterEntries();
  const matchedMonsters = filterMonsterEntries(allMonsters);
  const monsters = matchedMonsters.slice(0, MASTER_ROOM_BESTIARY_RESULT_LIMIT);
  let selectedId = MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId || "";
  let selectedMonster = matchedMonsters.find((entry, index) => String(getBestiaryEntryId(entry, index)) === String(selectedId)) || null;
  if (!selectedMonster && matchedMonsters[0]) {
    selectedMonster = matchedMonsters[0];
    selectedId = getBestiaryEntryId(selectedMonster, 0);
    MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = selectedId;
  }
  return { allMonsters, matchedMonsters, monsters, selectedId, selectedMonster };
}

function bindBestiaryPickerDomActions(host) {
  if (!host) return;
  const select = host.querySelector("#masterRuntimeEnemySelect");
  if (select && select.dataset.boundBestiarySelect !== "1" && select.dataset.boundBestiarySelectLocal !== "1") {
    select.dataset.boundBestiarySelectLocal = "1";
    select.addEventListener("change", () => {
      MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = select.value || "";
      refreshBestiaryPickerDom(host);
    });
  }
  host.querySelectorAll('[data-master-runtime-action="select-bestiary-monster"]').forEach((button) => {
    if (button.dataset.boundBestiaryCardLocal === "1") return;
    button.dataset.boundBestiaryCardLocal = "1";
    button.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = button.dataset.bestiaryId || "";
      refreshBestiaryPickerDom(host);
    });
  });
}

function refreshBestiaryPickerDom(root = null) {
  if (typeof document === "undefined") return;
  const host = root || getSection("cabinet-masterroom");
  if (!host) return;
  const activeInput = host.querySelector("#masterRuntimeEnemySearch");
  const hadFocus = document.activeElement === activeInput;
  const selectionStart = hadFocus ? activeInput.selectionStart : null;
  const selectionEnd = hadFocus ? activeInput.selectionEnd : null;
  const { allMonsters, matchedMonsters, monsters, selectedId, selectedMonster } = getBestiaryMonsterSelection();

  const select = host.querySelector("#masterRuntimeEnemySelect");
  if (select) {
    select.innerHTML = renderMonsterOptions(monsters, selectedId, monsters.length ? "Выбрать монстра" : "Бестиарий пуст");
    select.value = selectedId || "";
  }

  const status = host.querySelector("[data-master-runtime-bestiary-status]") || host.querySelector(".master-runtime-bestiary-bridge-status");
  if (status) {
    const limited = matchedMonsters.length > monsters.length ? ` • первые ${monsters.length}` : "";
    status.textContent = `${getBestiaryBridgeStatusText()} • найдено ${matchedMonsters.length} из ${allMonsters.length}${limited}`;
  }

  const cardsSlot = host.querySelector("[data-master-runtime-bestiary-cards]");
  if (cardsSlot) cardsSlot.innerHTML = renderMonsterCards(monsters, selectedId);
  else {
    const cards = host.querySelector(".master-runtime-bestiary-card-list");
    if (cards) cards.outerHTML = renderMonsterCards(monsters, selectedId);
  }

  const summarySlot = host.querySelector("[data-master-runtime-bestiary-summary-slot]");
  if (summarySlot) summarySlot.innerHTML = renderBestiaryMonsterSummary(selectedMonster);
  else {
    const summary = host.querySelector(".master-runtime-bestiary-summary");
    if (summary) summary.outerHTML = renderBestiaryMonsterSummary(selectedMonster);
  }

  bindBestiaryPickerDomActions(host);
  if (hadFocus && activeInput) {
    try {
      activeInput.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) activeInput.setSelectionRange(selectionStart, selectionEnd);
    } catch (_) {}
  }
}

function setBestiarySearchQuery(value = "") {
  // Round 48: только сохраняем строку. Фильтрация/DOM-обновление идут после debounce,
  // иначе 2–3 тысячи statblock'ов перебирались на каждую введённую букву.
  MASTER_ROOM_STATE.ui.bestiaryMonsterSearch = value || "";
}

function renderOptions(items, selectedId = "", placeholder = "Выбрать") {
  const opts = [`<option value="">${escapeHtml(placeholder)}</option>`];
  safeArray(items).forEach((item) => {
    const id = displayText(item.id || item.entry_id || item.title || item.name, "");
    const label = displayText(item.name || item.title, id || placeholder);
    opts.push(`<option value="${escapeHtml(id)}" ${String(id) === String(selectedId) ? "selected" : ""}>${escapeHtml(label)}</option>`);
  });
  return opts.join("");
}

function bestiaryEntryToCombatEnemy(entry) {
  const summary = buildBestiaryCombatSummary(entry || {});
  const importedFeatures = [
    ...safeArray(summary.traits),
    ...safeArray(summary.bonus_actions),
    ...safeArray(summary.reactions),
    ...safeArray(summary.legendary_actions),
    ...safeArray(summary.mythic_actions),
    ...safeArray(summary.lair_actions),
  ];
  const monsterResources = safeArray(cloneCombatProfileValue(summary.resources, []));
  const monsterResourcesById = Object.fromEntries(monsterResources.map((resource) => [resource.id, resource]));
  return {
    entry_id: makeId("enemy"),
    type: "enemy",
    entity_kind: "enemy",
    disposition: "hostile",
    name: summary.name || "Монстр",
    player_name: "Бестиарий",
    portrait_url: displayText(entry?.image || entry?.portrait_url || entry?.avatar_url, ""),
    initiative: rollDie(20) + safeNumber(summary.initiative, 0),
    initiative_modifier: safeNumber(summary.initiative, 0),
    hp_current: summary.hp,
    hp_max: summary.hp,
    hp_formula: summary.hp_formula,
    ac: summary.ac,
    ac_raw: summary.ac_raw,
    speed: summary.speed,
    movement: cloneCombatProfileValue(summary.movement, {}),
    status: summary.readiness.ready_for_combat ? "ready" : "review",
    life_state: "conscious",
    conditions: [],
    condition_immunities: safeArray(summary.condition_immunities),
    source: "bestiary",
    source_kind: "bestiary",
    source_url: summary.source_url,
    bestiary_id: summary.id,
    bestiary_adapter_version: 3,
    bestiary_contract_version: summary.bestiary_contract_version,
    bestiary_compiled: cloneCombatProfileValue(summary.compiled, {}),
    bestiary_readiness: cloneCombatProfileValue(summary.readiness, {}),
    bestiary_summary: summary,
    snapshot: entry,
    challenge_rating: summary.challenge,
    proficiency_bonus: summary.proficiency_bonus,
    items: safeArray(entry?.items || entry?.equipment),
    inventory: safeArray(entry?.items || entry?.equipment),
    equipped_items: safeArray(entry?.equipment),
    buffs: safeArray(entry?.buffs || entry?.effects),
    debuffs: safeArray(entry?.debuffs),
    class_name: [summary.challenge ? `CR ${summary.challenge}` : "", summary.type].filter(Boolean).join(" • "),
    race: [summary.size, summary.type].filter(Boolean).join(" • "),
    attacks: safeArray(summary.attacks),
    actions: safeArray(summary.actions),
    bonus_actions: safeArray(summary.bonus_actions),
    reactions: safeArray(summary.reactions),
    legendary_actions: safeArray(summary.legendary_actions),
    mythic_actions: safeArray(summary.mythic_actions),
    lair_actions: safeArray(summary.lair_actions),
    multiattacks: safeArray(summary.multiattacks),
    multiattack_count: Math.max(1, safeNumber(summary.multiattack_count, 1)),
    attacks_per_action: Math.max(1, safeNumber(summary.attacks_per_action, 1)),
    features: importedFeatures,
    traits: safeArray(summary.traits),
    abilities: cloneCombatProfileValue(summary.abilities, {}),
    ability_modifiers: cloneCombatProfileValue(summary.ability_modifiers, {}),
    saves: safeArray(summary.saves),
    skills: safeArray(summary.skills),
    senses: cloneCombatProfileValue(summary.senses_contract, {}),
    senses_raw: safeArray(summary.senses),
    resistances: safeArray(summary.resistances),
    vulnerabilities: safeArray(summary.vulnerabilities),
    immunities: safeArray(summary.immunities),
    defenses_contract: cloneCombatProfileValue(summary.defenses_contract, {}),
    monster_resources: monsterResources,
    monster_resources_by_id: monsterResourcesById,
    legendary_action_points: cloneCombatProfileValue(monsterResourcesById["legendary-action-points"], null),
    turn_flags: {},
    scene_state: normalizeCombatSceneToken({ ...entry, size: summary.size }, 0, "enemy"),
    turn_resources: makeDefaultTurnResources(summary.speed),
  };
}

function memberFromCurrentUser() {
  const user = getCurrentUser();
  const memberId = makeId("member");
  const lss = isolateMasterLssSnapshotForMember(getLssSnapshot(), memberId);
  return {
    id: memberId,
    user_id: user?.id || user?.email || makeId("user"),
    profile_binding_id: lss.profile_binding_id,
    profile_character_id: lss.profile_character_id,
    profile_fingerprint: lss.profile_fingerprint,
    profile_revision: lss.profile_revision,
    profile_updated_at: lss.profile_updated_at,
    profile_owner_user_id: lss.profile_owner_user_id,
    nickname: displayText(user?.nickname || user?.display_name || user?.email, "Игрок"),
    email: safeText(user?.email, ""),
    role: "leader",
    online: true,
    selected_character_name: lss.name || displayText(user?.nickname || user?.email, "Персонаж"),
    portrait_url: lss.portrait_url || displayText(user?.avatar_url, ""),
    level: lss.level || 1,
    class_name: lss.class_name || "Персонаж",
    subclass: lss.subclass || "",
    race: lss.race || "",
    subrace: lss.subrace || "",
    background: lss.background || "",
    hp_current: lss.hp_current,
    hp_max: lss.hp_max,
    temp_hp: lss.temp_hp,
    ac: lss.ac,
    speed: lss.speed,
    initiative: lss.initiative,
    proficiency_bonus: lss.proficiency_bonus,
    abilities: cloneCombatProfileValue(lss.abilities, {}),
    saves: cloneCombatProfileValue(lss.saves, {}),
    skills: cloneCombatProfileValue(lss.skills, {}),
    attacks: safeArray(cloneCombatProfileValue(lss.attacks, [])),
    spells: sanitizeMasterCombatSpellCollection(cloneCombatProfileValue(lss.spells, [])),
    spell_slots: normalizeMasterRuntimeSpellSlots(cloneCombatProfileValue(lss.spell_slots, [])),
    spell_slot_pools: safeArray(cloneCombatProfileValue(lss.spell_slot_pools, [])),
    pact_magic: cloneCombatProfileValue(lss.pact_magic, null),
    spellcasting_profiles: safeArray(cloneCombatProfileValue(lss.spellcasting_profiles, [])),
    class_progression: safeArray(cloneCombatProfileValue(lss.class_progression, [])),
    hit_dice: safeArray(cloneCombatProfileValue(lss.hit_dice, [])),
    spells_meta: cloneCombatProfileValue(lss.spells_meta, {}),
    spellcasting: cloneCombatProfileValue(lss.spellcasting, {}),
    combat_profile: cloneCombatProfileValue(lss.combat_profile, {}),
    attacks_per_action: Math.max(1, safeNumber(lss.attacks_per_action, 1)),
    class_resources: safeArray(cloneCombatProfileValue(lss.class_resources, [])),
    class_resources_by_class: cloneCombatProfileValue(lss.class_resources_by_class, {}),
    source_effects: cloneCombatProfileValue(lss.source_effects, {}),
    item_actions: safeArray(cloneCombatProfileValue(lss.item_actions, [])),
    item_passives: safeArray(cloneCombatProfileValue(lss.item_passives, [])),
    lss_compiled: cloneCombatProfileValue(lss.lss_compiled, {}),
    lss_readiness: cloneCombatProfileValue(lss.lss_readiness, {}),
    lss_bridge_mode: lss.lss_bridge_mode,
    features: safeArray(cloneCombatProfileValue(lss.features, [])),
    visibility: { ...DEFAULT_VISIBILITY },
    sheet: cloneCombatProfileValue(lss.sheet, {}),
    inventory: safeArray(cloneCombatProfileValue(lss.inventory, [])),
    equipped_items: safeArray(cloneCombatProfileValue(lss.equipped_items, [])),
    buffs: safeArray(cloneCombatProfileValue(lss.buffs, [])),
    debuffs: safeArray(cloneCombatProfileValue(lss.debuffs, [])),
    conditions: safeArray(cloneCombatProfileValue(lss.conditions, [])),
    resistances: safeArray(cloneCombatProfileValue(lss.resistances, [])),
    vulnerabilities: safeArray(cloneCombatProfileValue(lss.vulnerabilities, [])),
    immunities: safeArray(cloneCombatProfileValue(lss.immunities, [])),
    source_kind: "lss",
    notes: "",
  };
}

function applyLssSnapshotToMember(member, lss = getLssSnapshot()) {
  if (!member || !lss) return member;
  const hasProfile = Boolean(lss.name || (lss.sheet && Object.keys(lss.sheet).length));
  if (!hasProfile) return member;
  const isolated = isolateMasterLssSnapshotForMember(lss, member.id);
  member.profile_binding_id = isolated.profile_binding_id;
  member.profile_character_id = isolated.profile_character_id;
  member.profile_fingerprint = isolated.profile_fingerprint;
  member.profile_revision = isolated.profile_revision;
  member.profile_updated_at = isolated.profile_updated_at;
  member.profile_owner_user_id = isolated.profile_owner_user_id;
  member.selected_character_name = isolated.name || member.selected_character_name;
  member.portrait_url = isolated.portrait_url || member.portrait_url;
  member.level = isolated.level || member.level;
  member.class_name = isolated.class_name || member.class_name;
  member.subclass = isolated.subclass || member.subclass;
  member.race = isolated.race || member.race;
  member.subrace = isolated.subrace || member.subrace;
  member.background = isolated.background || member.background;
  member.hp_current = isolated.hp_current;
  member.hp_max = isolated.hp_max;
  member.temp_hp = isolated.temp_hp;
  member.ac = isolated.ac;
  member.speed = isolated.speed;
  member.initiative = isolated.initiative;
  member.proficiency_bonus = isolated.proficiency_bonus;
  member.abilities = cloneCombatProfileValue(isolated.abilities, {});
  member.saves = cloneCombatProfileValue(isolated.saves, {});
  member.skills = cloneCombatProfileValue(isolated.skills, {});
  member.attacks = safeArray(cloneCombatProfileValue(isolated.attacks, []));
  member.spells = sanitizeMasterCombatSpellCollection(cloneCombatProfileValue(isolated.spells, []));
  member.spell_slots = normalizeMasterRuntimeSpellSlots(cloneCombatProfileValue(isolated.spell_slots, []));
  member.spell_slot_pools = safeArray(cloneCombatProfileValue(isolated.spell_slot_pools, []));
  member.pact_magic = cloneCombatProfileValue(isolated.pact_magic, null);
  member.spellcasting_profiles = safeArray(cloneCombatProfileValue(isolated.spellcasting_profiles, []));
  member.class_progression = safeArray(cloneCombatProfileValue(isolated.class_progression, []));
  member.hit_dice = safeArray(cloneCombatProfileValue(isolated.hit_dice, []));
  member.spells_meta = cloneCombatProfileValue(isolated.spells_meta, {});
  member.spellcasting = cloneCombatProfileValue(isolated.spellcasting, {});
  member.combat_profile = cloneCombatProfileValue(isolated.combat_profile, {});
  member.attacks_per_action = Math.max(1, safeNumber(isolated.attacks_per_action, 1));
  member.class_resources = safeArray(cloneCombatProfileValue(isolated.class_resources, []));
  member.class_resources_by_class = cloneCombatProfileValue(isolated.class_resources_by_class, {});
  member.source_effects = cloneCombatProfileValue(isolated.source_effects, {});
  member.item_actions = safeArray(cloneCombatProfileValue(isolated.item_actions, []));
  member.item_passives = safeArray(cloneCombatProfileValue(isolated.item_passives, []));
  member.lss_compiled = cloneCombatProfileValue(isolated.lss_compiled, {});
  member.lss_readiness = cloneCombatProfileValue(isolated.lss_readiness, {});
  member.lss_bridge_mode = displayText(isolated.lss_bridge_mode, "legacy");
  member.features = safeArray(cloneCombatProfileValue(isolated.features, []));
  member.inventory = safeArray(cloneCombatProfileValue(isolated.inventory, []));
  member.equipped_items = safeArray(cloneCombatProfileValue(isolated.equipped_items, []));
  member.buffs = safeArray(cloneCombatProfileValue(isolated.buffs, []));
  member.debuffs = safeArray(cloneCombatProfileValue(isolated.debuffs, []));
  member.conditions = safeArray(cloneCombatProfileValue(isolated.conditions, []));
  member.resistances = safeArray(cloneCombatProfileValue(isolated.resistances, []));
  member.vulnerabilities = safeArray(cloneCombatProfileValue(isolated.vulnerabilities, []));
  member.immunities = safeArray(cloneCombatProfileValue(isolated.immunities, []));
  member.sheet = cloneCombatProfileValue(isolated.sheet, {});
  return member;
}

function ensureCurrentUserInTable(table) {
  const user=getCurrentUser();
  if (!table || !(user?.id || user?.email || user?.nickname)) return;
  const existing = getCurrentMember(table);
  if (existing) {
    applyLssSnapshotToMember(existing);
    return;
  }
  table.members = [memberFromCurrentUser(), ...safeArray(table.members)];
}

function hpPercent(entry) {
  const max = Math.max(1, safeNumber(entry.hp_max, 1));
  return Math.max(0, Math.min(100, Math.round((safeNumber(entry.hp_current, 0) / max) * 100)));
}

function rollDie(sides = 20) {
  return Math.floor(Math.random() * sides) + 1;
}

function parseDice(expression = "d20") {
  const text = String(expression || "d20").trim().toLowerCase();
  const match = text.match(/^(\d*)d(\d+)(?:\s*([+-])\s*(\d+))?$/);
  if (!match) return { dice: text, rolls: [rollDie(20)], modifier: 0, total: rollDie(20) };
  const count = Math.max(1, safeNumber(match[1] || 1, 1));
  const sides = Math.max(2, safeNumber(match[2], 20));
  const sign = match[3] === "-" ? -1 : 1;
  const modifier = match[4] ? sign * safeNumber(match[4], 0) : 0;
  const rolls = Array.from({ length: Math.min(count, 20) }, () => rollDie(sides));
  const total = rolls.reduce((sum, value) => sum + value, 0) + modifier;
  return { dice: text, rolls, modifier, total };
}

function stageLabel(key) {
  return MASTER_TABS.find((tab) => tab.key === key)?.label || "Стол";
}

function renderAvatar(src, label, className = "master-runtime-avatar") {
  if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(label)}" class="${escapeHtml(className)}-img">`;
  const fallbackLetter = displayText(label, "?").slice(0, 1).toUpperCase();
  return `<span class="${escapeHtml(className)}-fallback">${escapeHtml(fallbackLetter)}</span>`;
}

function renderMetric(label, value, icon = "◇") {
  return `
    <div class="master-runtime-metric">
      <span>${escapeHtml(icon)}</span>
      <div>
        <strong>${escapeHtml(displayText(value, "—"))}</strong>
        <small>${escapeHtml(label)}</small>
      </div>
    </div>
  `;
}


function ensureMasterRoomRuntimeStylePatch() {
  // Round 37: временный layout-patch внутри JS, потому что Master Room ещё активно
  // перестраивается. Когда структура стабилизируется, эти правила стоит перенести
  // в frontend/css/modules/master-room.css и объединить с общими стилями LSS/GM UI.
  if (typeof document === "undefined") return;
  if (document.getElementById("master-room-runtime-round37-style")) return;
  const style = document.createElement("style");
  style.id = "master-room-runtime-round37-style";
  style.textContent = String.raw`
    .master-runtime-shell[data-master-runtime] .master-runtime-hero-actions-context {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      justify-content: flex-end;
      align-items: center;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-hero-actions-context .btn {
      width: auto !important;
      min-width: 0;
      min-height: 36px;
      padding: 8px 12px;
      flex: 0 0 auto;
      white-space: nowrap;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-inline-quick-actions {
      padding: 14px 16px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-inline-quick-actions .master-runtime-panel-head {
      margin-bottom: 10px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-quick-grid,
    .master-runtime-shell[data-master-runtime] .master-runtime-context-grid {
      display: flex !important;
      flex-wrap: wrap;
      grid-template-columns: none !important;
      gap: 10px;
      align-items: stretch;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-context-grid .btn,
    .master-runtime-shell[data-master-runtime] .master-runtime-action-chip {
      width: auto !important;
      min-width: 118px;
      max-width: 220px;
      min-height: 38px;
      padding: 9px 13px;
      flex: 0 1 auto;
      line-height: 1.1;
      white-space: normal;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-stage-combat-round32 {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
      align-items: start;
      gap: 16px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-host-round32 {
      min-width: 0;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-round32 {
      grid-column: 1 / -1;
      position: static !important;
      padding: 0;
      overflow: hidden;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-round32 > summary {
      cursor: pointer;
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px;
      color: var(--gold, #e9c978);
      text-transform: uppercase;
      letter-spacing: .08em;
      font-weight: 800;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-round32 > summary::-webkit-details-marker {
      display: none;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      padding: 0 16px 16px;
      align-items: end;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid .master-runtime-bridge-note,
    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-actions {
      grid-column: 1 / -1;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid label {
      margin: 0;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid .btn {
      width: auto !important;
      min-height: 40px;
      padding: 9px 13px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid .btn-primary {
      min-width: 220px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-compact-events .master-runtime-mini-journal-head {
      width: 100%;
      border: 0;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 0;
      font: inherit;
      text-align: left;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-compact-events .master-runtime-mini-journal-head:hover span,
    .master-runtime-shell[data-master-runtime] .master-runtime-compact-events .master-runtime-mini-journal-head:focus-visible span {
      color: var(--teal-2, #9be5ed);
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-compact-events [data-master-runtime-action="open-journal"] {
      width: auto !important;
      min-width: 150px;
      margin-top: 8px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-dice-drawer {
      position: static !important;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-dice-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-dice-grid .btn {
      width: auto !important;
      min-height: 38px;
      padding: 8px 10px;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref .combat-ref-main,
    .master-runtime-shell[data-master-runtime] .combat-layout,
    .master-runtime-shell[data-master-runtime] .combat-main-grid {
      min-width: 0;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-side-card,
    .master-runtime-shell[data-master-runtime] .combat-dice-panel,
    .master-runtime-shell[data-master-runtime] .combat-tactical-card {
      position: static !important;
    }



    .master-runtime-shell[data-master-runtime] .master-runtime-hero-clean {
      align-items: center;
      gap: 18px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-hero-clean .master-runtime-hero-stats {
      margin-left: auto;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-inline-exit {
      border: 1px solid rgba(159, 225, 232, .22);
      background: rgba(3, 15, 19, .42);
      color: rgba(235, 246, 247, .78);
      border-radius: 999px;
      padding: 3px 9px;
      font-size: 12px;
      font-weight: 800;
      cursor: pointer;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-inline-exit:hover,
    .master-runtime-shell[data-master-runtime] .master-runtime-inline-exit:focus-visible {
      color: #061015;
      background: linear-gradient(180deg, #c7f6ff, #78c7d1);
      outline: none;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-layout {
      align-items: start;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-stage-combat-round32 {
      grid-template-columns: minmax(0, 1fr) minmax(300px, 380px);
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-rail-combat .master-runtime-context-grid {
      display: grid !important;
      grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
      gap: 8px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-rail-combat .master-runtime-action-chip,
    .master-runtime-shell[data-master-runtime] .master-runtime-rail-combat .master-runtime-context-grid .btn {
      min-width: 0 !important;
      width: 100% !important;
      min-height: 38px;
      padding: 8px 10px;
      font-size: 13px;
      border-radius: 14px;
      white-space: normal;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-round32 {
      margin-top: 12px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-round32:not([open]) > summary {
      padding: 12px 14px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-actions .btn {
      min-width: 0 !important;
      width: auto !important;
      flex: 0 1 auto;
      padding-inline: 12px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid > .btn,
    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid > label {
      min-width: 0;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-mini-journal-open {
      width: 100%;
      border: 1px solid rgba(159, 225, 232, .24);
      background: rgba(7, 21, 27, .58);
      color: rgba(236, 247, 248, .9);
      border-radius: 14px;
      padding: 9px 11px;
      margin: 8px 0 10px;
      font-weight: 900;
      cursor: pointer;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-mini-journal-open:hover,
    .master-runtime-shell[data-master-runtime] .master-runtime-mini-journal-open:focus-visible {
      background: linear-gradient(180deg, #c7f6ff, #75c7d1);
      color: #061015;
      outline: none;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-event-list.compact {
      cursor: pointer;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-event-list.compact:hover .master-runtime-event-row {
      border-color: rgba(159, 225, 232, .22);
    }
    @media (max-width: 1280px) {
      .master-runtime-shell[data-master-runtime] .master-runtime-stage-combat-round32 {
        grid-template-columns: 1fr;
      }

      .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    @media (max-width: 760px) {
      .master-runtime-shell[data-master-runtime] .master-runtime-context-grid .btn,
      .master-runtime-shell[data-master-runtime] .master-runtime-action-chip,
      .master-runtime-shell[data-master-runtime] .master-runtime-hero-actions-context .btn {
        flex: 1 1 100%;
        max-width: none;
      }

      .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid {
        grid-template-columns: 1fr;
      }
    }
  `;


  style.textContent += String.raw`

    /* Round 37: убираем визуальный мусор вокруг Master Room, не трогая parent-модалку руками.
       Если тонкая верхняя линия всё ещё останется, значит она живёт выше #cabinet-masterroom
       и её надо будет переносить в общий cabinet/modal CSS. */
    #cabinet-masterroom::before,
    #cabinet-masterroom .master-runtime-shell::before,
    #cabinet-masterroom .master-runtime-inline-quick-actions:empty {
      display: none !important;
      content: none !important;
    }

    .master-runtime-shell[data-master-runtime] {
      margin-top: 0 !important;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-subline {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-inline-exit,
    .master-runtime-shell[data-master-runtime] .master-runtime-inline-lobby {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 34px;
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid rgba(141, 222, 232, .28);
      background: rgba(8, 17, 22, .76);
      color: rgba(244, 231, 194, .92);
      font-weight: 800;
      cursor: pointer;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid {
      display: grid !important;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      align-items: end;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-actions {
      grid-column: 1 / -1;
      display: flex !important;
      flex-wrap: wrap;
      gap: 8px;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-actions .btn,
    .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid > .btn {
      width: auto !important;
      min-height: 38px;
      padding: 8px 12px;
      flex: 0 0 auto;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-grid {
      display: grid !important;
      grid-template-columns: repeat(2, minmax(138px, 1fr));
      gap: 8px;
      max-width: 100%;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card {
      min-width: 0 !important;
      width: 100% !important;
      padding: 9px 10px !important;
      gap: 8px !important;
      overflow: hidden;
      cursor: pointer;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card strong {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: clamp(13px, .9vw, 15px);
      line-height: 1.1;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card span {
      flex: 0 0 34px;
      width: 34px;
      height: 34px;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-filter,
    .master-runtime-shell[data-master-runtime] .master-runtime-mini-journal-open,
    .master-runtime-shell[data-master-runtime] .master-runtime-event-list.compact {
      cursor: pointer;
      pointer-events: auto;
    }

    @media (max-width: 1360px) {
      .master-runtime-shell[data-master-runtime] .master-runtime-combat-setup-grid {
        grid-template-columns: 1fr;
      }
    }
  `;


  style.textContent += String.raw`
    /* Round 38: боевой блок действий должен быть рабочей карточкой, а не узкой
       невнятной колонкой. Это runtime-слой до выноса в master-room.css/combat.css. */
    .master-runtime-shell[data-master-runtime] .combat-ref-layout {
      display: grid !important;
      grid-template-columns: minmax(0, 1fr) minmax(360px, 430px) !important;
      align-items: start !important;
      gap: 16px !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-side {
      display: flex !important;
      flex-direction: column !important;
      gap: 12px !important;
      align-self: start !important;
      min-height: 0 !important;
      height: auto !important;
      background: transparent !important;
      border: 0 !important;
      box-shadow: none !important;
      padding: 0 !important;
      pointer-events: auto !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-target-card { order: 1; }
    .master-runtime-shell[data-master-runtime] .combat-ref-actions { order: 2; }
    .master-runtime-shell[data-master-runtime] .combat-ref-composer { order: 3; }
    .master-runtime-shell[data-master-runtime] .combat-ref-last-roll-card { order: 4; }
    .master-runtime-shell[data-master-runtime] .combat-ref-env-card { order: 5; }

    .master-runtime-shell[data-master-runtime] .combat-ref-actions,
    .master-runtime-shell[data-master-runtime] .combat-ref-composer,
    .master-runtime-shell[data-master-runtime] .combat-ref-target-card,
    .master-runtime-shell[data-master-runtime] .combat-ref-last-roll-card,
    .master-runtime-shell[data-master-runtime] .combat-ref-env-card {
      width: 100% !important;
      max-width: none !important;
      position: static !important;
      pointer-events: auto !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-grid {
      display: grid !important;
      grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
      gap: 10px !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card {
      min-width: 0 !important;
      min-height: 58px !important;
      width: 100% !important;
      padding: 10px 12px !important;
      overflow: visible !important;
      cursor: pointer !important;
      pointer-events: auto !important;
      position: relative !important;
      z-index: 3 !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card > * {
      pointer-events: none !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card strong {
      display: block !important;
      min-width: 0 !important;
      overflow: visible !important;
      text-overflow: clip !important;
      white-space: normal !important;
      font-size: 15px !important;
      line-height: 1.12 !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-card span {
      flex: 0 0 38px !important;
      width: 38px !important;
      height: 38px !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-composer .combat-ref-roll-form {
      display: grid !important;
      gap: 10px !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-mode[hidden] {
      display: none !important;
    }

    .master-runtime-shell[data-master-runtime] .combat-ref-action-mode:not([hidden]) {
      display: block !important;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-lobby-tools {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
      margin: 12px 0 0;
    }

    .master-runtime-shell[data-master-runtime] .master-runtime-lobby-search {
      min-height: 42px;
    }

    @media (max-width: 1280px) {
      .master-runtime-shell[data-master-runtime] .combat-ref-layout {
        grid-template-columns: 1fr !important;
      }
    }
  `;


  style.textContent += String.raw`
    /* Round 40: краткая сводка монстра из Бестиария перед добавлением в бой.
       Пишем поверх текущих CSS, потому что Master Room ещё собирается модульно. */
    #cabinet-masterroom .master-runtime-bestiary-picker {
      grid-column: 1 / -1;
      display: grid;
      grid-template-columns: minmax(180px, .7fr) minmax(220px, 1fr);
      gap: 10px;
      align-items: end;
    }

    #cabinet-masterroom .master-runtime-bestiary-summary {
      grid-column: 1 / -1;
      display: grid;
      gap: 10px;
      padding: 12px;
      border: 1px solid rgba(159, 225, 232, .16);
      border-radius: 18px;
      background: linear-gradient(135deg, rgba(10, 25, 31, .82), rgba(7, 13, 17, .64));
    }

    #cabinet-masterroom .master-runtime-bestiary-summary-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }

    #cabinet-masterroom .master-runtime-bestiary-summary-head h4 {
      margin: 0;
      color: var(--gold, #f4e0a4);
      font-size: 18px;
      line-height: 1.1;
    }

    #cabinet-masterroom .master-runtime-bestiary-summary-head small {
      color: rgba(227, 242, 243, .62);
      font-weight: 800;
    }

    #cabinet-masterroom .master-runtime-bestiary-stat-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }

    #cabinet-masterroom .master-runtime-bestiary-stat {
      min-height: 54px;
      padding: 9px 10px;
      border: 1px solid rgba(159, 225, 232, .12);
      border-radius: 14px;
      background: rgba(3, 12, 16, .52);
    }

    #cabinet-masterroom .master-runtime-bestiary-stat small {
      display: block;
      color: rgba(176, 197, 199, .72);
      text-transform: uppercase;
      letter-spacing: .06em;
      font-size: 10px;
      margin-bottom: 3px;
    }

    #cabinet-masterroom .master-runtime-bestiary-stat strong {
      display: block;
      color: #f8ecc8;
      font-size: 16px;
      line-height: 1.1;
    }

    #cabinet-masterroom .master-runtime-bestiary-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    #cabinet-masterroom .master-runtime-bestiary-chip {
      display: inline-flex;
      align-items: center;
      min-height: 28px;
      max-width: 100%;
      padding: 5px 9px;
      border-radius: 999px;
      border: 1px solid rgba(159, 225, 232, .14);
      background: rgba(231, 207, 139, .07);
      color: rgba(242, 236, 216, .9);
      font-size: 12px;
      font-weight: 800;
    }

    #cabinet-masterroom .master-runtime-bestiary-summary-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    #cabinet-masterroom .master-runtime-bestiary-summary-actions .btn {
      width: auto !important;
      min-height: 38px;
      padding: 8px 12px;
    }

    #cabinet-masterroom .master-runtime-bestiary-review-note {
      margin: 0;
      color: rgba(178, 199, 201, .78);
      font-size: 12px;
      line-height: 1.35;
    }

    @media (max-width: 900px) {
      #cabinet-masterroom .master-runtime-bestiary-picker,
      #cabinet-masterroom .master-runtime-bestiary-stat-grid {
        grid-template-columns: 1fr;
      }
    }
  `;

  style.textContent += String.raw`
    /* Round 42: сцена/мини-карта как контракт для movement, line-of-sight, высоты и укрытий. */
    #cabinet-masterroom .master-runtime-scene-mini-panel {
      display: grid;
      gap: 10px;
    }

    #cabinet-masterroom .master-runtime-scene-map {
      position: relative;
      min-height: 170px;
      overflow: hidden;
      border: 1px solid rgba(159, 225, 232, .16);
      border-radius: 18px;
      background: radial-gradient(circle at 30% 22%, rgba(74, 168, 181, .2), transparent 34%), linear-gradient(135deg, rgba(7, 19, 26, .94), rgba(4, 8, 12, .92));
      background-size: cover;
      background-position: center;
      box-shadow: inset 0 0 0 1px rgba(244, 214, 140, .04);
    }

    #cabinet-masterroom .master-runtime-scene-map.full {
      grid-column: 1 / -1;
      min-height: 260px;
    }

    #cabinet-masterroom .master-runtime-scene-map.has-grid::after {
      content: "";
      position: absolute;
      inset: 0;
      pointer-events: none;
      opacity: .28;
      background-image: linear-gradient(rgba(159, 225, 232, .12) 1px, transparent 1px), linear-gradient(90deg, rgba(159, 225, 232, .12) 1px, transparent 1px);
      background-size: 24px 24px;
    }

    #cabinet-masterroom .master-runtime-scene-map-meta {
      position: absolute;
      left: 10px;
      top: 10px;
      z-index: 4;
      display: grid;
      gap: 2px;
      max-width: calc(100% - 20px);
      padding: 7px 9px;
      border: 1px solid rgba(244, 214, 140, .16);
      border-radius: 12px;
      background: rgba(3, 10, 14, .72);
      backdrop-filter: blur(6px);
    }

    #cabinet-masterroom .master-runtime-scene-map-meta strong {
      color: #f4e0a4;
      font-size: 12px;
      line-height: 1.1;
    }

    #cabinet-masterroom .master-runtime-scene-map-meta small {
      color: rgba(225, 242, 243, .68);
      font-size: 11px;
    }

    #cabinet-masterroom .master-runtime-map-token {
      position: absolute;
      z-index: 5;
      transform: translate(-50%, -50%);
      width: var(--master-token-size, 30px);
      height: var(--master-token-size, 30px);
      border-radius: 999px;
      border: 1px solid rgba(244, 214, 140, .7);
      background: radial-gradient(circle at 30% 25%, rgba(255, 255, 255, .28), rgba(36, 105, 116, .92));
      color: #061015;
      font-weight: 1000;
      cursor: pointer;
      box-shadow: 0 8px 18px rgba(0, 0, 0, .42);
    }

    #cabinet-masterroom .master-runtime-map-token.enemy {
      border-radius: 10px;
      background: radial-gradient(circle at 30% 25%, rgba(255, 255, 255, .22), rgba(137, 56, 48, .94));
      color: #fff0df;
    }

    #cabinet-masterroom .master-runtime-map-token.dead {
      opacity: .45;
      filter: grayscale(.7);
      text-decoration: line-through;
    }

    #cabinet-masterroom .master-runtime-map-token.is-hidden {
      opacity: .36;
      border-style: dashed;
    }

    #cabinet-masterroom .master-runtime-scene-map-empty {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      color: rgba(225, 242, 243, .58);
      font-weight: 800;
      text-align: center;
      padding: 20px;
    }

    #cabinet-masterroom .master-runtime-scene-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      color: rgba(225, 242, 243, .62);
      font-size: 12px;
      font-weight: 800;
    }

    #cabinet-masterroom .master-runtime-scene-contract-panel {
      grid-column: 1 / -1;
      display: grid;
      gap: 12px;
      padding: 12px;
      border: 1px solid rgba(159, 225, 232, .16);
      border-radius: 18px;
      background: linear-gradient(135deg, rgba(10, 25, 31, .78), rgba(7, 13, 17, .56));
    }

    #cabinet-masterroom .master-runtime-scene-contract-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      align-items: end;
    }

    #cabinet-masterroom .master-runtime-scene-token-editor {
      display: grid;
      gap: 8px;
    }

    #cabinet-masterroom .master-runtime-scene-token-row {
      display: grid;
      grid-template-columns: minmax(140px, 1fr) repeat(3, minmax(70px, 90px)) minmax(110px, 140px) minmax(92px, auto) auto;
      gap: 8px;
      align-items: end;
      padding: 8px;
      border: 1px solid rgba(159, 225, 232, .1);
      border-radius: 14px;
      background: rgba(3, 10, 14, .38);
    }

    #cabinet-masterroom .master-runtime-scene-visible-toggle {
      display: flex;
      min-height: 38px;
      align-items: center;
      gap: 7px;
      white-space: nowrap;
      color: rgba(225, 242, 243, .8);
      font-weight: 800;
    }

    @media (max-width: 1100px) {
      #cabinet-masterroom .master-runtime-scene-contract-grid,
      #cabinet-masterroom .master-runtime-scene-token-row {
        grid-template-columns: 1fr 1fr;
      }
    }

    @media (max-width: 720px) {
      #cabinet-masterroom .master-runtime-scene-contract-grid,
      #cabinet-masterroom .master-runtime-scene-token-row {
        grid-template-columns: 1fr;
      }
    }
  `;

  style.textContent += String.raw`
    /* Round 43: ручное движение токена по сцене без полноценного VTT-движка. */
    #cabinet-masterroom .master-runtime-movement-panel {
      display: grid;
      gap: 10px;
    }

    #cabinet-masterroom .master-runtime-movement-status {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    #cabinet-masterroom .master-runtime-movement-status > div {
      padding: 8px 10px;
      border: 1px solid rgba(159, 225, 232, .12);
      border-radius: 13px;
      background: rgba(3, 10, 14, .42);
    }

    #cabinet-masterroom .master-runtime-movement-status small,
    #cabinet-masterroom .master-runtime-move-distance {
      color: rgba(225, 242, 243, .66);
      font-size: 11px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: .05em;
    }

    #cabinet-masterroom .master-runtime-movement-status strong {
      display: block;
      margin-top: 2px;
      color: #f7e7b0;
      font-size: 14px;
    }

    #cabinet-masterroom .master-runtime-move-distance {
      display: grid;
      gap: 5px;
    }

    #cabinet-masterroom .master-runtime-move-distance input {
      width: 100%;
    }

    #cabinet-masterroom .master-runtime-move-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 7px;
    }

    #cabinet-masterroom .master-runtime-move-btn,
    #cabinet-masterroom .master-runtime-move-center,
    #cabinet-masterroom .master-runtime-move-height .btn {
      min-width: 0 !important;
      width: 100% !important;
      min-height: 36px;
      padding: 7px 8px;
      text-align: center;
    }

    #cabinet-masterroom .master-runtime-move-center {
      display: grid;
      place-items: center;
      border: 1px solid rgba(244, 214, 140, .12);
      border-radius: 12px;
      color: rgba(244, 214, 140, .7);
      background: rgba(231, 207, 139, .05);
      font-weight: 1000;
    }

    #cabinet-masterroom .master-runtime-move-height {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 7px;
    }

    #cabinet-masterroom .master-runtime-move-free {
      display: flex;
      align-items: center;
      gap: 7px;
      color: rgba(225, 242, 243, .74);
      font-size: 12px;
      font-weight: 800;
    }

    /* Round 44: правила движения, рывок/отступление и видимый пул Бестиария. */
    #cabinet-masterroom .master-runtime-move-rule-badges,
    #cabinet-masterroom .master-runtime-move-rule-reasons,
    #cabinet-masterroom .master-runtime-move-maneuvers {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    #cabinet-masterroom .master-runtime-move-rule-badges span,
    #cabinet-masterroom .master-runtime-move-rule-reasons span {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 4px 8px;
      border: 1px solid rgba(159, 225, 232, .13);
      border-radius: 999px;
      background: rgba(3, 10, 14, .48);
      color: rgba(225, 242, 243, .78);
      font-size: 11px;
      font-weight: 850;
    }

    #cabinet-masterroom .master-runtime-move-maneuvers .btn {
      width: auto !important;
      min-width: 0 !important;
      min-height: 34px;
      padding: 7px 10px;
      white-space: nowrap;
    }

    #cabinet-masterroom .master-runtime-bestiary-card-list {
      grid-column: 1 / -1;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      max-height: 220px;
      overflow: auto;
      padding-right: 4px;
    }

    #cabinet-masterroom .master-runtime-bestiary-card {
      display: grid;
      gap: 4px;
      min-height: 76px;
      padding: 9px 10px;
      text-align: left;
      border: 1px solid rgba(159, 225, 232, .12);
      border-radius: 14px;
      background: rgba(3, 10, 14, .46);
      color: rgba(225, 242, 243, .86);
      cursor: pointer;
    }

    #cabinet-masterroom .master-runtime-bestiary-card.active {
      border-color: rgba(244, 214, 140, .5);
      background: linear-gradient(135deg, rgba(231, 207, 139, .13), rgba(24, 95, 108, .16));
      box-shadow: inset 0 0 0 1px rgba(244, 214, 140, .1);
    }

    #cabinet-masterroom .master-runtime-bestiary-card strong {
      color: #f4e0a4;
      font-size: 13px;
      line-height: 1.15;
    }

    #cabinet-masterroom .master-runtime-bestiary-card small,
    #cabinet-masterroom .master-runtime-bestiary-card em {
      color: rgba(225, 242, 243, .66);
      font-size: 11px;
      font-style: normal;
      line-height: 1.2;
    }

    #cabinet-masterroom .master-runtime-scene-contract-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      grid-column: 1 / -1;
    }

    #cabinet-masterroom .master-runtime-scene-contract-actions .btn {
      width: auto !important;
      min-height: 36px;
      padding: 7px 11px;
    }

    @media (max-width: 980px) {
      #cabinet-masterroom .master-runtime-bestiary-card-list {
        grid-template-columns: 1fr;
      }
    }
  `;


  style.textContent += String.raw`
    /* Round 45: hover-preview маршрута и защита от мисклика. */
    #cabinet-masterroom .master-runtime-route-preview-svg {
      position: absolute;
      inset: 0;
      z-index: 3;
      width: 100%;
      height: 100%;
      pointer-events: none;
      opacity: 0;
      transition: opacity .12s ease;
    }

    #cabinet-masterroom .master-runtime-scene-map.has-route-preview .master-runtime-route-preview-svg {
      opacity: 1;
    }

    #cabinet-masterroom .master-runtime-route-preview-svg line {
      stroke: rgba(147, 231, 242, .92);
      stroke-width: 1.2;
      stroke-dasharray: 3 2;
      filter: drop-shadow(0 0 5px rgba(77, 210, 226, .58));
    }

    #cabinet-masterroom .master-runtime-route-preview-svg circle {
      fill: rgba(244, 214, 140, .96);
      stroke: rgba(3, 10, 14, .8);
      stroke-width: .6;
      filter: drop-shadow(0 0 8px rgba(244, 214, 140, .52));
    }

    #cabinet-masterroom .master-runtime-scene-map.route-preview-bad .master-runtime-route-preview-svg line {
      stroke: rgba(245, 112, 101, .9);
    }

    #cabinet-masterroom .master-runtime-scene-map.route-preview-bad .master-runtime-route-preview-svg circle {
      fill: rgba(245, 112, 101, .94);
    }

    #cabinet-masterroom .master-runtime-route-preview-card {
      position: absolute;
      z-index: 6;
      max-width: min(270px, 70%);
      transform: translate(8px, -50%);
      padding: 7px 9px;
      border: 1px solid rgba(159, 225, 232, .24);
      border-radius: 12px;
      background: rgba(3, 10, 14, .88);
      color: rgba(235, 250, 252, .92);
      font-size: 11px;
      font-weight: 800;
      line-height: 1.25;
      box-shadow: 0 10px 26px rgba(0, 0, 0, .34);
      pointer-events: none;
    }

    #cabinet-masterroom .master-runtime-scene-map.route-preview-bad .master-runtime-route-preview-card,
    #cabinet-masterroom .master-runtime-move-preview-status.bad {
      border-color: rgba(245, 112, 101, .42);
      color: #ffd0ca;
    }

    #cabinet-masterroom .master-runtime-move-preview-status {
      padding: 8px 10px;
      border: 1px solid rgba(159, 225, 232, .16);
      border-radius: 12px;
      background: rgba(3, 10, 14, .5);
      color: rgba(225, 242, 243, .86);
      font-size: 12px;
      font-weight: 850;
      line-height: 1.3;
    }

    #cabinet-masterroom .master-runtime-move-btn:hover:not(:disabled),
    #cabinet-masterroom .master-runtime-move-btn:focus-visible:not(:disabled) {
      outline: 1px solid rgba(244, 214, 140, .48);
      box-shadow: 0 0 0 3px rgba(244, 214, 140, .08), 0 0 22px rgba(77, 210, 226, .14);
    }
  `;



  style.textContent += String.raw`
    /* Round 46: боевой фокус, токены и пул монстров без визуального шума. */
    #cabinet-masterroom .master-runtime-map-token.is-current-turn {
      z-index: 8;
      border-color: rgba(112, 230, 243, .98) !important;
      box-shadow: 0 0 0 3px rgba(112, 230, 243, .18), 0 0 28px rgba(112, 230, 243, .42) !important;
      filter: saturate(1.18) brightness(1.12);
      transform: translate(-50%, -50%) scale(1.08);
    }

    #cabinet-masterroom .master-runtime-map-token.is-current-turn::after {
      content: "";
      position: absolute;
      inset: -9px;
      border: 1px solid rgba(244, 214, 140, .5);
      border-radius: inherit;
      animation: masterRuntimePulse46 1.45s ease-in-out infinite;
      pointer-events: none;
    }

    #cabinet-masterroom .master-runtime-map-token.is-current-target {
      z-index: 7;
      border-color: rgba(246, 170, 104, .86) !important;
      box-shadow: 0 0 0 3px rgba(246, 170, 104, .14), 0 0 20px rgba(246, 170, 104, .28) !important;
    }

    #cabinet-masterroom .master-runtime-map-token.is-muted-turn:not(.dead):not(.is-hidden) {
      opacity: .58;
      filter: grayscale(.26) saturate(.78) brightness(.9);
    }

    #cabinet-masterroom .master-runtime-map-token.dead,
    #cabinet-masterroom .master-runtime-map-token.defeated,
    #cabinet-masterroom .master-runtime-map-token.killed {
      opacity: .34 !important;
      filter: grayscale(.82) brightness(.72) !important;
      border-style: dashed !important;
    }

    #cabinet-masterroom .master-runtime-map-token.dead span::after,
    #cabinet-masterroom .master-runtime-map-token.defeated span::after,
    #cabinet-masterroom .master-runtime-map-token.killed span::after {
      content: " ✕";
      color: #ff9d93;
      font-size: 10px;
    }

    #cabinet-masterroom .combat-ref-init-card:not(.is-active):not(.is-defeated) {
      opacity: .58;
      filter: grayscale(.28) saturate(.74);
    }

    #cabinet-masterroom .combat-ref-init-card.is-active {
      border-color: rgba(112, 230, 243, .96) !important;
      box-shadow: 0 0 0 3px rgba(112, 230, 243, .13), 0 0 28px rgba(112, 230, 243, .25) !important;
      filter: saturate(1.16) brightness(1.08);
    }

    #cabinet-masterroom .combat-ref-init-card.is-defeated {
      opacity: .36 !important;
      filter: grayscale(.82) brightness(.68) !important;
    }

    #cabinet-masterroom .combat-ref-roster-card:not(.is-defeated) {
      transition: opacity .12s ease, filter .12s ease, border-color .12s ease;
    }

    #cabinet-masterroom .master-runtime-bestiary-card-list {
      scroll-margin-top: 110px;
    }

    @keyframes masterRuntimePulse46 {
      0%, 100% { opacity: .3; transform: scale(.95); }
      50% { opacity: .9; transform: scale(1.06); }
    }
  `;



  style.textContent += String.raw`
    /* Round 47: локальный поиск Бестиария без полного rerender + единая плашка выбранного токена. */
    #cabinet-masterroom .master-runtime-bestiary-picker,
    #cabinet-masterroom .master-runtime-bestiary-card-list,
    #cabinet-masterroom .master-runtime-bestiary-summary {
      scroll-margin-top: 140px;
    }

    #cabinet-masterroom .master-runtime-bestiary-card-list {
      max-height: 260px;
      overflow: auto;
      overscroll-behavior: contain;
      padding-right: 6px;
    }

    #cabinet-masterroom .master-runtime-bestiary-card-list::-webkit-scrollbar {
      width: 8px;
    }

    #cabinet-masterroom .master-runtime-bestiary-card-list::-webkit-scrollbar-thumb {
      background: rgba(159, 225, 232, .28);
      border-radius: 999px;
    }

    #cabinet-masterroom .master-runtime-map-token.is-selected-combatant {
      z-index: 7;
      border-color: rgba(244, 214, 140, .9) !important;
      box-shadow: 0 0 0 3px rgba(244, 214, 140, .16), 0 0 20px rgba(244, 214, 140, .24) !important;
      filter: saturate(1.04) brightness(1.06);
    }

    #cabinet-masterroom .master-runtime-selected-combat-panel {
      background: linear-gradient(135deg, rgba(7, 22, 28, .94), rgba(11, 36, 45, .84));
    }

    #cabinet-masterroom .master-runtime-selected-combat-head {
      display: grid;
      grid-template-columns: 46px 1fr;
      gap: 10px;
      align-items: center;
      margin-bottom: 10px;
    }

    #cabinet-masterroom .master-runtime-selected-combat-avatar {
      width: 46px;
      height: 46px;
      display: grid;
      place-items: center;
      border: 1px solid rgba(244, 214, 140, .28);
      border-radius: 14px;
      background: rgba(3, 10, 14, .48);
      overflow: hidden;
    }

    #cabinet-masterroom .master-runtime-selected-combat-head strong {
      display: block;
      color: var(--gold, #ead7a0);
      font-size: 17px;
      line-height: 1.1;
    }

    #cabinet-masterroom .master-runtime-selected-combat-head small,
    #cabinet-masterroom .master-runtime-selected-combat-panel .small {
      color: rgba(216, 232, 235, .68);
    }

    #cabinet-masterroom .master-runtime-selected-combat-stats {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-bottom: 10px;
    }

    #cabinet-masterroom .master-runtime-selected-combat-stats > div {
      padding: 8px 9px;
      border: 1px solid rgba(159, 225, 232, .14);
      border-radius: 12px;
      background: rgba(2, 12, 16, .44);
    }

    #cabinet-masterroom .master-runtime-selected-combat-stats small {
      display: block;
      color: rgba(216, 232, 235, .6);
      font-size: 10px;
      font-weight: 900;
      text-transform: uppercase;
      letter-spacing: .04em;
    }

    #cabinet-masterroom .master-runtime-selected-combat-stats strong {
      color: rgba(255, 246, 211, .96);
      font-size: 16px;
    }

    #cabinet-masterroom .master-runtime-selected-combat-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin: 8px 0;
    }

    #cabinet-masterroom .master-runtime-selected-combat-chips span {
      max-width: 100%;
      padding: 5px 8px;
      border: 1px solid rgba(244, 214, 140, .18);
      border-radius: 999px;
      background: rgba(244, 214, 140, .07);
      color: rgba(255, 246, 211, .9);
      font-size: 11px;
      font-weight: 850;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    #cabinet-masterroom .master-runtime-selected-combat-actions {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-top: 10px;
    }

    #cabinet-masterroom .master-runtime-selected-combat-actions .btn:first-child:last-child,
    #cabinet-masterroom .master-runtime-selected-combat-actions .btn:nth-child(3) {
      grid-column: 1 / -1;
    }

    /* Принадлежность и состояние не смешиваем: hostile всегда красный,
       фокус хода/цели рисуется отдельным внешним кольцом. */
    #cabinet-masterroom .master-runtime-map-token.enemy,
    #cabinet-masterroom .master-runtime-map-token.hostile {
      border-color: rgba(255, 142, 126, .88);
      background: radial-gradient(circle at 30% 25%, rgba(255, 255, 255, .22), rgba(139, 43, 38, .96));
      color: #fff1e7;
    }
    #cabinet-masterroom .master-runtime-map-token.ally,
    #cabinet-masterroom .master-runtime-map-token.friendly {
      border-color: rgba(136, 226, 236, .78);
      background: radial-gradient(circle at 30% 25%, rgba(255, 255, 255, .25), rgba(31, 104, 116, .94));
      color: #eaffff;
    }
    #cabinet-masterroom .master-runtime-map-token.neutral {
      border-color: rgba(239, 204, 126, .82);
      background: radial-gradient(circle at 30% 25%, rgba(255, 255, 255, .2), rgba(116, 86, 42, .94));
      color: #fff4d0;
    }

    #cabinet-masterroom .master-runtime-table-card-wrap {
      position: relative;
      min-width: 0;
    }
    #cabinet-masterroom .master-runtime-table-card-wrap .master-runtime-table-card {
      width: 100%;
      padding-right: 92px;
    }
    #cabinet-masterroom .master-runtime-table-delete {
      position: absolute;
      right: 9px;
      top: 50%;
      z-index: 3;
      width: auto !important;
      min-width: 0 !important;
      min-height: 32px;
      padding: 6px 9px;
      transform: translateY(-50%);
    }
    #cabinet-masterroom .master-runtime-panel-head-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
    }
  `;
  document.head.appendChild(style);
}

function ensureMasterRoomJournalStylePatch() {
  if (document.getElementById("master-room-journal-round49-style")) return;
  const style = document.createElement("style");
  style.id = "master-room-journal-round49-style";
  style.textContent = String.raw`
    #cabinet-masterroom .master-runtime-stage-journal-filtered {
      grid-template-columns: minmax(0, 1.45fr) minmax(280px, .55fr);
      align-items: start;
    }
    #cabinet-masterroom .master-runtime-journal-list-panel,
    #cabinet-masterroom .master-runtime-journal-details-panel { min-width: 0; }
    #cabinet-masterroom .master-runtime-journal-toolbar {
      display: grid;
      grid-template-columns: minmax(220px, 1fr) minmax(170px, .45fr) auto;
      gap: 10px;
      align-items: end;
      margin-bottom: 10px;
    }
    #cabinet-masterroom .master-runtime-journal-toolbar label { display: grid; gap: 5px; min-width: 0; }
    #cabinet-masterroom .master-runtime-journal-toolbar label > span {
      color: rgba(239, 204, 126, .92);
      font-size: 12px;
      font-weight: 900;
      text-transform: uppercase;
      letter-spacing: .04em;
    }
    #cabinet-masterroom .master-runtime-journal-filter-row {
      display: flex;
      gap: 7px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    #cabinet-masterroom .master-runtime-journal-filter {
      min-height: 34px;
      padding: 6px 11px;
      border: 1px solid rgba(239, 204, 126, .22);
      border-radius: 999px;
      background: rgba(3, 12, 16, .48);
      color: rgba(236, 239, 232, .78);
      font-weight: 850;
      cursor: pointer;
    }
    #cabinet-masterroom .master-runtime-journal-filter:hover,
    #cabinet-masterroom .master-runtime-journal-filter.active {
      border-color: rgba(93, 220, 236, .72);
      background: rgba(18, 102, 116, .34);
      color: #f7efd2;
      box-shadow: 0 0 0 1px rgba(93, 220, 236, .12) inset;
    }
    #cabinet-masterroom .master-runtime-event-list-compact {
      max-height: min(62vh, 720px);
      overflow: auto;
      padding-right: 4px;
      scrollbar-gutter: stable;
    }
    #cabinet-masterroom .master-runtime-event-list-compact .master-runtime-event-row {
      display: grid;
      grid-template-columns: 42px minmax(0, 1fr) auto;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 10px 12px;
      text-align: left;
    }
    #cabinet-masterroom .master-runtime-event-row.active {
      border-color: rgba(93, 220, 236, .62);
      background: linear-gradient(90deg, rgba(17, 98, 112, .24), rgba(6, 18, 24, .58));
    }
    #cabinet-masterroom .master-runtime-event-copy { min-width: 0; display: grid; gap: 2px; }
    #cabinet-masterroom .master-runtime-event-copy strong,
    #cabinet-masterroom .master-runtime-event-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #cabinet-masterroom .master-runtime-event-kicker {
      color: rgba(239, 204, 126, .82);
      font-size: 10px;
      font-weight: 900;
      text-transform: uppercase;
      letter-spacing: .04em;
    }
    #cabinet-masterroom .master-runtime-journal-more { width: 100%; margin-top: 10px; }
    #cabinet-masterroom .master-runtime-journal-detail-head { display: flex; justify-content: space-between; gap: 10px; color: rgba(239, 204, 126, .9); font-weight: 900; }
    #cabinet-masterroom .master-runtime-journal-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: 12px 0; }
    #cabinet-masterroom .master-runtime-journal-facts > div { display: grid; gap: 3px; padding: 9px; border: 1px solid rgba(93, 220, 236, .14); border-radius: 12px; background: rgba(3, 12, 16, .38); }
    #cabinet-masterroom .master-runtime-journal-facts small { color: rgba(180, 195, 197, .65); text-transform: uppercase; font-size: 10px; font-weight: 900; }
    @media (max-width: 1100px) {
      #cabinet-masterroom .master-runtime-stage-journal-filtered { grid-template-columns: 1fr; }
      #cabinet-masterroom .master-runtime-journal-toolbar { grid-template-columns: 1fr 1fr; }
      #cabinet-masterroom .master-runtime-journal-toolbar .btn { grid-column: 1 / -1; }
    }
  `;
  document.head.appendChild(style);
}

function ensureMasterRoomRecoveryStylePatch() {
  if (typeof document === "undefined" || document.getElementById("master-room-recovery-pass-style")) return;
  const style = document.createElement("style");
  style.id = "master-room-recovery-pass-style";
  style.textContent = String.raw`
    #cabinet-masterroom .master-runtime-combat-recovery-toolbar {
      grid-column: 1 / -1;
      position: sticky;
      top: 6px;
      z-index: 45;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 14px;
      border: 1px solid rgba(94, 222, 236, .24);
      border-radius: 16px;
      background: linear-gradient(120deg, rgba(10, 31, 36, .94), rgba(6, 18, 25, .94));
    }
    #cabinet-masterroom .master-runtime-combat-recovery-toolbar > div { min-width: 0; margin-right: auto; display: grid; gap: 2px; }
    #cabinet-masterroom .master-runtime-combat-recovery-toolbar strong { color: #f1d79a; font-family: Georgia, serif; font-size: 20px; }
    #cabinet-masterroom .master-runtime-combat-recovery-toolbar small { color: rgba(199, 215, 218, .7); }
    #cabinet-masterroom .master-runtime-delete-table-visible {
      border-color: rgba(255, 102, 92, .72) !important;
      background: linear-gradient(180deg, rgba(157, 45, 42, .96), rgba(91, 20, 24, .98)) !important;
      color: #fff3ee !important;
      box-shadow: 0 0 0 1px rgba(255, 120, 108, .18) inset, 0 7px 20px rgba(95, 18, 23, .26);
    }

    /* Видимая сторона боя. Статус, текущий ход и выбранная цель не имеют права
       перекрашивать врага в зелёный/бирюзовый: они добавляют только внешний фокус. */
    #cabinet-masterroom .combat-ref-init-card.is-hostile,
    #cabinet-masterroom .combat-ref-roster-card.is-hostile,
    #cabinet-masterroom .combat-ref-target-card.is-hostile,
    #cabinet-masterroom .combat-ref-turn-banner.is-hostile {
      border-color: rgba(239, 73, 68, .78) !important;
      background: linear-gradient(145deg, rgba(76, 18, 22, .94), rgba(13, 12, 18, .98)) !important;
      box-shadow: inset 0 0 0 1px rgba(255, 122, 109, .12);
    }
    #cabinet-masterroom .combat-ref-init-card.is-hostile.is-active,
    #cabinet-masterroom .combat-ref-turn-banner.is-hostile {
      box-shadow: 0 0 0 2px rgba(239, 73, 68, .76), 0 0 28px rgba(239, 73, 68, .28) !important;
    }
    #cabinet-masterroom .combat-ref-init-card.is-hostile .combat-ref-init-portrait,
    #cabinet-masterroom .combat-ref-roster-card.is-hostile .combat-ref-roster-portrait,
    #cabinet-masterroom .combat-ref-target-card.is-hostile .combat-ref-target-portrait,
    #cabinet-masterroom .combat-ref-turn-banner.is-hostile .combat-ref-turn-portrait {
      border-color: rgba(255, 120, 106, .76) !important;
      background: radial-gradient(circle at 30% 20%, rgba(255, 133, 111, .18), rgba(43, 9, 14, .94)) !important;
    }
    #cabinet-masterroom .is-hostile .combat-ref-hp-meter,
    #cabinet-masterroom .combat-ref-hp-meter[data-hp-side="hostile"] {
      border-color: rgba(255, 108, 96, .48) !important;
      background: rgba(56, 10, 15, .82) !important;
    }
    #cabinet-masterroom .is-hostile .combat-ref-hp-meter__fill,
    #cabinet-masterroom .combat-ref-hp-meter[data-hp-side="hostile"] .combat-ref-hp-meter__fill {
      background: linear-gradient(90deg, #9f2529, #e64d43) !important;
      box-shadow: 0 0 16px rgba(230, 77, 67, .4) !important;
    }
    #cabinet-masterroom .is-hostile .combat-ref-kicker,
    #cabinet-masterroom .is-hostile .combat-ref-init-name,
    #cabinet-masterroom .is-hostile .combat-ref-roster-top strong {
      color: #ffaaa0 !important;
    }
    #cabinet-masterroom .master-runtime-stage-game-board { display: block !important; width: 100%; max-width: none; }
    #cabinet-masterroom .master-runtime-shell.is-game-board .master-runtime-layout { grid-template-columns: minmax(0, 1fr) !important; }
    #cabinet-masterroom .master-runtime-shell.is-game-board .master-runtime-main { width: 100%; max-width: none; }
    #cabinet-masterroom .master-runtime-game-board { display: grid; gap: 12px; min-width: 0; }
    #cabinet-masterroom .master-runtime-game-board-toolbar {
      position: sticky; top: 6px; z-index: 45;
      display: flex; align-items: center; gap: 14px; padding: 14px 16px;
      border: 1px solid rgba(224, 184, 104, .22); border-radius: 16px;
      background: linear-gradient(130deg, rgba(19, 33, 33, .98), rgba(5, 19, 27, .98));
    }
    #cabinet-masterroom .master-runtime-game-board-toolbar > div:first-child { margin-right: auto; min-width: 0; }
    #cabinet-masterroom .master-runtime-game-board-toolbar small { color: #d8aa57; font-weight: 900; letter-spacing: .05em; }
    #cabinet-masterroom .master-runtime-game-board-toolbar h3 { margin: 2px 0; color: #f4dfae; font: 700 28px/1.05 Georgia, serif; }
    #cabinet-masterroom .master-runtime-game-board-toolbar p { margin: 0; color: rgba(210, 224, 226, .72); }
    #cabinet-masterroom .master-runtime-game-board-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
    #cabinet-masterroom .master-runtime-game-board-initiative { display: flex; gap: 8px; overflow-x: auto; padding: 7px 2px 10px; }
    #cabinet-masterroom .master-runtime-game-board-init-card {
      flex: 0 0 154px; min-width: 0; display: grid; grid-template-columns: 36px minmax(0, 1fr); gap: 2px 8px;
      align-items: center; text-align: left; padding: 8px 10px; border-radius: 13px;
      border: 1px solid rgba(102, 218, 230, .18); background: rgba(5, 16, 22, .88); color: #e8e2cf;
    }
    #cabinet-masterroom .master-runtime-game-board-init-card > span { grid-row: 1 / 3; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 50%; border: 1px solid currentColor; font: 700 18px Georgia, serif; }
    #cabinet-masterroom .master-runtime-game-board-init-card strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #cabinet-masterroom .master-runtime-game-board-init-card small { color: rgba(205, 216, 217, .65); font-size: 10px; }
    #cabinet-masterroom .master-runtime-game-board-init-card.is-hostile { border-color: rgba(224, 71, 71, .55); color: #ff9b8f; background: linear-gradient(145deg, rgba(74, 15, 18, .88), rgba(22, 11, 16, .94)); }
    #cabinet-masterroom .master-runtime-game-board-init-card.is-ally { color: #84e9ee; }
    #cabinet-masterroom .master-runtime-game-board-init-card.is-active { box-shadow: 0 0 0 2px #f0c66c, 0 0 24px rgba(240, 198, 108, .24); }
    #cabinet-masterroom .master-runtime-game-board-init-card.is-dead { filter: grayscale(1); opacity: .42; }
    #cabinet-masterroom .master-runtime-game-board-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(290px, 340px); gap: 12px; align-items: start; min-width: 0; }
    #cabinet-masterroom .master-runtime-game-board-map-panel { min-width: 0; padding: 10px; border: 1px solid rgba(80, 194, 211, .18); border-radius: 18px; background: rgba(2, 10, 15, .8); }
    #cabinet-masterroom .master-runtime-game-board-map-panel .master-runtime-scene-map.full { width: 100%; min-height: clamp(520px, 67vh, 860px); aspect-ratio: auto !important; }
    #cabinet-masterroom .master-runtime-game-board-inspector { display: grid; gap: 12px; position: sticky; top: 8px; max-height: calc(100vh - 135px); overflow: auto; padding-right: 2px; }
    #cabinet-masterroom .master-runtime-game-board-legend { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 9px 4px 0; color: rgba(205, 218, 220, .68); font-size: 12px; }
    #cabinet-masterroom .master-runtime-game-board-legend i { display: inline-block; width: 10px; height: 10px; margin-right: 4px; border-radius: 50%; }
    #cabinet-masterroom .master-runtime-game-board-legend i.ally { background: #59d9df; }
    #cabinet-masterroom .master-runtime-game-board-legend i.hostile { background: #d94a4a; }
    #cabinet-masterroom .master-runtime-game-board-legend i.turn { background: #e9c165; box-shadow: 0 0 0 2px rgba(233, 193, 101, .25); }
    #cabinet-masterroom .master-runtime-game-board-legend small { margin-left: auto; }
    #cabinet-masterroom .master-runtime-combat-setup-round32:not([open]) { padding: 0 !important; }
    #cabinet-masterroom .master-runtime-combat-setup-round32:not([open]) > summary { margin: 0 !important; }
    @media (max-width: 1100px) {
      #cabinet-masterroom .master-runtime-game-board-layout { grid-template-columns: 1fr; }
      #cabinet-masterroom .master-runtime-game-board-inspector { position: static; max-height: none; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 720px) {
      #cabinet-masterroom .master-runtime-game-board-toolbar { align-items: flex-start; flex-direction: column; }
      #cabinet-masterroom .master-runtime-game-board-actions { justify-content: flex-start; }
      #cabinet-masterroom .master-runtime-game-board-inspector { grid-template-columns: 1fr; }
      #cabinet-masterroom .master-runtime-game-board-map-panel .master-runtime-scene-map.full { min-height: 460px; }
    }
  `;
  document.head.appendChild(style);
}


function ensureMasterRoomGameBoardEditorStylePatch() {
  if (typeof document === "undefined" || document.getElementById("master-room-game-board-editor-v18-style")) return;
  const style = document.createElement("style");
  style.id = "master-room-game-board-editor-v18-style";
  style.textContent = `
    #cabinet-masterroom .master-runtime-board-editor-toolbar {
      display:grid; grid-template-columns:minmax(0,1fr) minmax(260px,.65fr) auto; gap:10px; align-items:center;
      padding:10px 12px; border:1px solid rgba(83,205,218,.22); border-radius:16px;
      background:linear-gradient(135deg,rgba(7,25,31,.96),rgba(13,17,19,.95));
    }
    #cabinet-masterroom .master-runtime-board-editor-tools { display:flex; flex-wrap:wrap; gap:7px; }
    #cabinet-masterroom .master-runtime-board-editor-tools .btn.is-active { box-shadow:0 0 0 2px rgba(92,224,235,.22),0 0 22px rgba(55,188,201,.2); }
    #cabinet-masterroom .master-runtime-board-editor-status { display:grid; gap:2px; min-width:0; }
    #cabinet-masterroom .master-runtime-board-editor-status strong { color:#f2d896; }
    #cabinet-masterroom .master-runtime-board-editor-status span { color:rgba(222,232,232,.82); }
    #cabinet-masterroom .master-runtime-board-editor-status small { color:rgba(174,198,201,.62); }
    #cabinet-masterroom .master-runtime-board-editor-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:7px; }
    #cabinet-masterroom .master-runtime-scene-map.is-board-editor { cursor:crosshair; user-select:none; touch-action:none; }
    #cabinet-masterroom .master-runtime-scene-map.is-board-editor[data-board-tool="select"] { cursor:cell; }
    #cabinet-masterroom .master-runtime-scene-map.is-board-editor[data-board-tool="erase"] { cursor:not-allowed; }
    #cabinet-masterroom .master-runtime-scene-geometry-svg { position:absolute; inset:0; width:100%; height:100%; overflow:visible; z-index:2; pointer-events:none; }
    #cabinet-masterroom .master-runtime-scene-object { pointer-events:stroke; vector-effect:non-scaling-stroke; }
    #cabinet-masterroom .master-runtime-wall-object { stroke:#ff9677; stroke-width:5px; vector-effect:non-scaling-stroke; stroke-linecap:round; filter:drop-shadow(0 1px 2px #160907); }
    #cabinet-masterroom .master-runtime-obstacle-object { fill:#629bf34d; stroke:#9ccaff; stroke-width:2px; vector-effect:non-scaling-stroke; pointer-events:all; }
    #cabinet-masterroom .master-runtime-obstacle-object.cover-three_quarters { fill:#5682ce99; }
    #cabinet-masterroom .master-runtime-darkness-object { fill:rgba(38,13,56,.72); stroke:#985fc0; stroke-width:.6; pointer-events:all; }
    #cabinet-masterroom .master-runtime-light-object { pointer-events:all; }
    #cabinet-masterroom .master-runtime-light-object .dim { fill:rgba(245,194,82,.09); stroke:#ffdc7799; stroke-dasharray:4 5; vector-effect:non-scaling-stroke; stroke-width:1.5px; }
    #cabinet-masterroom .master-runtime-light-object .bright { fill:rgba(255,224,131,.16); stroke:#ffd469; vector-effect:non-scaling-stroke; stroke-width:2px; }
    #cabinet-masterroom .master-runtime-light-object .handle { fill:#ffe49a; stroke:#fff3c8; stroke-width:.4; }
    #cabinet-masterroom .master-runtime-board-draft-line { stroke:#60e4ef; stroke-width:1.1; stroke-dasharray:2 1; vector-effect:non-scaling-stroke; }
    #cabinet-masterroom .master-runtime-board-draft-rect { fill:rgba(80,215,225,.14); stroke:#60e4ef; stroke-width:.75; stroke-dasharray:2 1; vector-effect:non-scaling-stroke; }
    #cabinet-masterroom .master-runtime-board-draft-rect.is-darkness { fill:rgba(112,54,151,.28); stroke:#c184e8; }
    #cabinet-masterroom .master-runtime-scene-map .master-runtime-map-token { z-index:5; }
    #cabinet-masterroom .master-runtime-scene-object-list { display:grid; gap:7px; }
    #cabinet-masterroom .master-runtime-scene-object-row { display:flex; gap:8px; align-items:center; justify-content:space-between; padding:8px; border:1px solid rgba(116,161,166,.16); border-radius:11px; background:rgba(3,13,18,.55); }
    #cabinet-masterroom .master-runtime-scene-object-row > div { display:grid; gap:2px; min-width:0; }
    #cabinet-masterroom .master-runtime-scene-object-row strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#e9d39a; }
    #cabinet-masterroom .master-runtime-scene-object-row small { color:rgba(199,214,215,.62); }
    @media (max-width:1150px){ #cabinet-masterroom .master-runtime-board-editor-toolbar{grid-template-columns:1fr;} #cabinet-masterroom .master-runtime-board-editor-actions{justify-content:flex-start;} }

    /* v19: правый rail — компактные раскрывающиеся секции без второго журнала. */
    #cabinet-masterroom .master-runtime-rail-combat { align-content:start; }
    #cabinet-masterroom .master-runtime-rail-drawer {
      overflow:hidden; border:1px solid rgba(91,190,203,.17); border-radius:16px;
      background:linear-gradient(145deg,rgba(8,25,31,.92),rgba(4,14,19,.94));
    }
    #cabinet-masterroom .master-runtime-rail-drawer > summary {
      display:grid; grid-template-columns:minmax(0,1fr) auto 18px; gap:7px; align-items:center;
      min-height:50px; padding:10px 12px; cursor:pointer; list-style:none; user-select:none;
    }
    #cabinet-masterroom .master-runtime-rail-drawer > summary::-webkit-details-marker { display:none; }
    #cabinet-masterroom .master-runtime-rail-drawer > summary span { color:#ecd08d; font-weight:900; }
    #cabinet-masterroom .master-runtime-rail-drawer > summary small { color:rgba(186,207,209,.58); font-size:10px; text-align:right; }
    #cabinet-masterroom .master-runtime-rail-drawer > summary b { color:#75dce5; transition:transform .18s ease; }
    #cabinet-masterroom .master-runtime-rail-drawer[open] > summary b { transform:rotate(180deg); }
    #cabinet-masterroom .master-runtime-rail-drawer[open] > summary { border-bottom:1px solid rgba(91,190,203,.12); }
    #cabinet-masterroom .master-runtime-rail-drawer-body { padding:9px; }
    #cabinet-masterroom .master-runtime-rail-drawer-body > .master-runtime-panel {
      margin:0; padding:0; border:0; border-radius:0; background:transparent; box-shadow:none;
    }
    #cabinet-masterroom .master-runtime-rail-drawer-body > .master-runtime-panel > .master-runtime-panel-head { display:none; }
    #cabinet-masterroom .master-runtime-rail-drawer-selected { border-color:rgba(224,194,111,.25); }
    #cabinet-masterroom .master-runtime-rail-drawer-selected[open] { box-shadow:0 0 0 1px rgba(224,194,111,.08); }
    #cabinet-masterroom .master-runtime-rail-combat .master-runtime-compact-events { display:none!important; }
  `;
  document.head.appendChild(style);
}


function ensureMasterRoomVisionOverlayStylePatch() {
  if (typeof document === "undefined" || document.getElementById("master-room-vision-overlay-v20-style")) return;
  const style = document.createElement("style");
  style.id = "master-room-vision-overlay-v20-style";
  style.textContent = `
    #cabinet-masterroom .master-runtime-board-vision-toolbar {
      display:grid; grid-template-columns:auto minmax(230px,.7fr) minmax(220px,1fr); gap:10px; align-items:center;
      padding:10px 12px; border:1px solid rgba(111,189,226,.24); border-radius:16px;
      background:linear-gradient(135deg,rgba(7,18,31,.96),rgba(10,24,28,.94));
    }
    #cabinet-masterroom .master-runtime-board-vision-mode { display:flex; flex-wrap:wrap; gap:7px; }
    #cabinet-masterroom .master-runtime-board-vision-observer { display:grid; grid-template-columns:auto minmax(150px,1fr); gap:8px; align-items:center; color:#e7cf8f; font-weight:900; }
    #cabinet-masterroom .master-runtime-board-vision-observer select { min-width:0; }
    #cabinet-masterroom .master-runtime-board-vision-summary { display:grid; gap:2px; min-width:0; }
    #cabinet-masterroom .master-runtime-board-vision-summary strong { color:#9ce9ef; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    #cabinet-masterroom .master-runtime-board-vision-summary small { color:rgba(205,220,223,.67); }
    #cabinet-masterroom .master-runtime-vision-overlay-svg { position:absolute; inset:0; width:100%; height:100%; z-index:4; pointer-events:none; overflow:hidden; }
    #cabinet-masterroom .master-runtime-vision-fog { fill:#060b12; }
    #cabinet-masterroom .master-runtime-vision-ambient { fill:#02070d; }
    #cabinet-masterroom .master-runtime-vision-ambient.ambient-magical_darkness { fill:#12051d; }
    #cabinet-masterroom .master-runtime-vision-edge { fill:none; stroke:rgba(108,222,231,.32); stroke-width:.18; vector-effect:non-scaling-stroke; }
    /* Маршрут движения должен оставаться видимым поверх тумана войны. */
    #cabinet-masterroom .master-runtime-scene-map.is-token-vision .master-runtime-route-preview-svg { z-index:6; }
    #cabinet-masterroom .master-runtime-scene-map.is-token-vision .master-runtime-route-preview-card { z-index:8; }
    #cabinet-masterroom .master-runtime-scene-map.is-token-vision .master-runtime-map-token.is-vision-hidden { display:none!important; }
    #cabinet-masterroom .master-runtime-scene-map.is-token-vision .master-runtime-map-token.is-vision-detected {
      opacity:.48; filter:grayscale(.8) contrast(.85); border-style:dashed!important; box-shadow:0 0 0 2px rgba(211,204,166,.18)!important;
    }
    #cabinet-masterroom .master-runtime-scene-map.is-token-vision .master-runtime-map-token.is-vision-observer {
      z-index:7; box-shadow:0 0 0 3px rgba(242,204,104,.68),0 0 30px rgba(89,224,236,.42)!important;
    }
    #cabinet-masterroom .master-runtime-vision-inspector .master-runtime-vision-stats { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:7px; }
    #cabinet-masterroom .master-runtime-vision-inspector .master-runtime-vision-stats > div { display:grid; gap:2px; padding:8px; border:1px solid rgba(95,173,183,.16); border-radius:11px; background:rgba(2,12,18,.58); }
    #cabinet-masterroom .master-runtime-vision-inspector .master-runtime-vision-stats small { color:rgba(190,208,210,.62); text-transform:uppercase; font-size:9px; }
    #cabinet-masterroom .master-runtime-vision-inspector .master-runtime-vision-stats strong { color:#f0d490; font-size:20px; }
    #cabinet-masterroom .master-runtime-vision-target-list { display:grid; gap:6px; margin-top:7px; }
    #cabinet-masterroom .master-runtime-vision-target-list span { padding:7px 8px; border-radius:9px; background:rgba(5,17,23,.72); color:rgba(219,229,230,.76); font-size:12px; }
    @media (max-width:1150px){
      #cabinet-masterroom .master-runtime-board-vision-toolbar { grid-template-columns:1fr; }
      #cabinet-masterroom .master-runtime-board-vision-observer { grid-template-columns:1fr; }
    }
  `;
  document.head.appendChild(style);
}

function switchToCabinetTab(tabName = "myaccount") {
  try {
    if (window.cabinetModule?.switchCabinetTab) {
      window.cabinetModule.switchCabinetTab(tabName);
      return true;
    }
  } catch (_) {}

  try {
    const target = document.querySelector(`[data-cabinet-tab="${tabName}"]`) || document.querySelector('[data-cabinet-tab="myaccount"]');
    if (target) {
      target.click();
      return true;
    }
  } catch (_) {}

  return false;
}



function openCabinetTarget(tabName, label = "раздел") {
  const ok = switchToCabinetTab(tabName);
  if (!ok) showToast(`Не удалось открыть ${label}`);
  return ok;
}

function renderContextNavButtons(context = "table", canManage = false) {
  // Контекстная навигация Master Room. Это не новая бизнес-логика, а мост к уже
  // существующим модулям кабинета: LSS, Инвентарь, Карта, Бестиарий, Выдача.
  // Позже сюда подключим общий engine: actor = sheet + items + buffs/effects.
  const common = [
    ["open-lss", "📖 LSS"],
    ["open-inventory", "🎒 Инвентарь"],
    ["open-map", "🗺 Карта"],
  ];
  const byContext = {
    combat: [["open-game-board", "▦ Игровое поле"], ["open-bestiary-pool", "🐲 Пул монстров"], ["toggle-dice-drawer", "🎲 Кубы"], ["open-journal", "☷ Журнал"], ...(canManage ? [["open-bestiary-pool", "＋ Монстр"], ["add-enemy", "＋ Вручную"], ["start-combat", "⚔ Инициатива"]] : [])],
    grants: [["open-inventory", "🎒 Инвентарь"], ...(canManage ? [["create-custom-grant-item", "＋ Custom"], ["grant-reward", "✦ Выдать"]] : [])],
    traders: [["open-inventory", "🎒 Каталог"], ["open-map", "🗺 Сцена"], ...(canManage ? [["add-trader", "＋ Торговец"]] : [])],
    table: [["open-map", "🗺 Карта"], ["open-inventory", "🎒 Предметы"], ["open-lss", "📖 LSS"]],
    party: [["open-lss", "📖 LSS"], ["open-inventory", "🎒 Снаряжение"], ...(canManage ? [["add-current-user", "＋ Себя/LSS"]] : [])],
    characters: [["open-lss", "📖 LSS"], ["open-inventory", "🎒 Снаряжение"], ...(canManage ? [["add-current-user", "＋ Себя/LSS"]] : [])],
    access: [["open-map", "🗺 Карта"], ...(canManage ? [["save-access", "▣ Сохранить"]] : [])],
    journal: [["open-combat", "⚔ Бой"], ["open-map", "🗺 Карта"]],
  };
  const actions = byContext[context] || common;
  const unique = [];
  const seen = new Set();
  [...actions, ...common].forEach(([action, label]) => {
    if (seen.has(action)) return;
    seen.add(action);
    unique.push([action, label]);
  });
  return unique.map(([action, label]) => `<button class="btn master-runtime-action-chip" type="button" data-master-runtime-action="${escapeHtml(action)}">${escapeHtml(label)}</button>`).join("");
}

function renderActorModelHint(context = "combat") {
  // Не выводим это как правило D&D, это техническая подсказка для нас/GM:
  // откуда в будущем будут считаться КД, атаки, бафы и эффекты.
  const copy = context === "combat"
    ? "Персонаж: LSS + снаряжение + бафы. Противник: Бестиарий + модификаторы сцены."
    : "Master Room связывает LSS, инвентарь, карту, торговцев и журнал без ручного дубляжа.";
  return `<p class="master-runtime-muted master-runtime-bridge-note">${escapeHtml(copy)}</p>`;
}


function sanitizeMasterSvgId(value = "vision") {
  return displayText(value, "vision").replace(/[^a-zA-Z0-9_-]+/g, "_");
}

function getGameBoardVisionObserver(combat = {}, canManage = false) {
  const entries = safeArray(combat.entries);
  if (!entries.length) return null;
  if (!canManage) {
    const memberId = getCurrentMember(getActiveTable())?.id;
    return memberId ? entries.find((entry) => String(entry.membership_id || "") === String(memberId)) || null : null;
  }
  const explicitId = displayText(MASTER_ROOM_STATE.ui.gameBoardVisionObserverId, "");
  const selectedId = displayText(MASTER_ROOM_STATE.ui.selectedCombatEntryId, "");
  const currentId = displayText(getCurrentCombatEntry(combat)?.entry_id, "");
  const preferredIds = [explicitId, selectedId, currentId].filter(Boolean);
  for (const id of preferredIds) {
    const found = entries.find((entry) => String(entry.entry_id || entry.id || "") === String(id));
    if (found) return found;
  }
  return entries.find((entry) => normalizeCombatDisposition(entry) !== "hostile") || entries[0] || null;
}

function getGameBoardVisionContext(combat = {}, canManage = false) {
  const entries = safeArray(combat.entries);
  const scene = normalizeCombatScene(combat.scene || {});
  const requestedMode = MASTER_ROOM_STATE.ui.gameBoardVisionMode === "token" ? "token" : "gm";
  // Игрок не получает режим всеведения: для него карта всегда строится от лица токена.
  const mode = canManage ? requestedMode : "token";
  const observer = getGameBoardVisionObserver(combat, canManage);
  if (mode !== "token" || !observer) {
    return {
      mode,
      observer,
      snapshot: null,
      polygon: null,
      resultById: new Map(),
      error: "",
    };
  }

  try {
    const polygon = buildCombatVisionPolygon(observer, scene, { entries, rayCount: 240, maxRangeFt: scene.vision_radius_ft });
    const snapshot = buildCombatVisionSnapshot({ observer, entries, scene });
    const targets = safeArray(snapshot.targets).map((result) => result.distanceFt <= polygon.maxRangeFt
      ? result
      : { ...result, visible: false, detected: false });
    snapshot.targets = targets;
    snapshot.visibleTargetIds = targets.filter((target) => target.visible).map((target) => target.targetId);
    snapshot.hiddenTargetIds = targets.filter((target) => !target.detected).map((target) => target.targetId);
    return {
      mode: "token",
      observer,
      snapshot,
      polygon,
      resultById: new Map(safeArray(snapshot.targets).map((result) => [String(result.targetId || ""), result])),
      error: "",
    };
  } catch (error) {
    console.warn("Master Room: не удалось построить маску обзора", error);
    return {
      mode: "token",
      observer,
      snapshot: null,
      polygon: null,
      resultById: new Map(),
      error: error?.message || "Ошибка расчёта видимости",
    };
  }
}

function renderGameBoardVisionOverlay(vision = null, sceneRaw = {}) {
  if (vision?.mode !== "token") return "";
  if (!vision.observer || !vision.polygon) {
    return `<svg class="master-runtime-vision-overlay-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <rect class="master-runtime-vision-fog" x="0" y="0" width="100" height="100"></rect>
    </svg>`;
  }
  const scene = normalizeCombatScene(sceneRaw || {});
  const rulesScene = normalizeSceneRulesScene(scene);
  const width = Math.max(1, safeNumber(scene.width, 120));
  const height = Math.max(1, safeNumber(scene.height, 80));
  const pctX = (value) => clampSceneNumber(value, 0, width) / width * 100;
  const pctY = (value) => clampSceneNumber(value, 0, height) / height * 100;
  const points = safeArray(vision.polygon.points)
    .map((point) => `${pctX(point.x).toFixed(3)},${pctY(point.y).toFixed(3)}`)
    .join(" ");
  if (!points) return "";

  const idBase = sanitizeMasterSvgId(`${scene.id || "scene"}_${vision.observer.entry_id || vision.observer.id || "observer"}`);
  const outsideMaskId = `masterVisionOutside_${idBase}`;
  const ambientMaskId = `masterVisionAmbient_${idBase}`;
  const ambient = rulesScene.ambientLight;
  const ambientOpacity = ambient === "magical_darkness" ? 0.68 : ambient === "darkness" ? 0.52 : ambient === "dim" ? 0.20 : 0;

  const lightCuts = safeArray(scene.light_sources).filter((item) => item.active !== false).map((item) => {
    const brightX = Math.max(.1, safeNumber(item.bright_radius_ft, 20) / width * 100);
    const brightY = Math.max(.1, safeNumber(item.bright_radius_ft, 20) / height * 100);
    const dimX = Math.max(brightX, safeNumber(item.dim_radius_ft, 40) / width * 100);
    const dimY = Math.max(brightY, safeNumber(item.dim_radius_ft, 40) / height * 100);
    return `
      <ellipse cx="${pctX(item.x).toFixed(3)}" cy="${pctY(item.y).toFixed(3)}" rx="${dimX.toFixed(3)}" ry="${dimY.toFixed(3)}" fill="rgba(0,0,0,.50)"></ellipse>
      <ellipse cx="${pctX(item.x).toFixed(3)}" cy="${pctY(item.y).toFixed(3)}" rx="${brightX.toFixed(3)}" ry="${brightY.toFixed(3)}" fill="black"></ellipse>`;
  }).join("");

  return `
    <svg class="master-runtime-vision-overlay-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <mask id="${outsideMaskId}">
          <rect x="0" y="0" width="100" height="100" fill="white"></rect>
          <polygon points="${points}" fill="black"></polygon>
        </mask>
        <mask id="${ambientMaskId}">
          <rect x="0" y="0" width="100" height="100" fill="black"></rect>
          <polygon points="${points}" fill="white"></polygon>
          ${lightCuts}
        </mask>
      </defs>
      <rect class="master-runtime-vision-fog" x="0" y="0" width="100" height="100" mask="url(#${outsideMaskId})"></rect>
      ${ambientOpacity > 0 ? `<rect class="master-runtime-vision-ambient ambient-${escapeHtml(ambient)}" x="0" y="0" width="100" height="100" opacity="${ambientOpacity}" mask="url(#${ambientMaskId})"></rect>` : ""}
      <polygon class="master-runtime-vision-edge" points="${points}"></polygon>
    </svg>`;
}

function renderGameBoardVisionControls(combat, canManage, vision) {
  const entries = safeArray(combat.entries);
  const observerId = displayText(vision.observer?.entry_id || vision.observer?.id, "");
  const tokenMode = vision.mode === "token";
  return `
    <section class="master-runtime-board-vision-toolbar" data-master-runtime-vision-toolbar>
      <div class="master-runtime-board-vision-mode" role="group" aria-label="Режим обзора карты">
        ${canManage ? `<button class="btn ${tokenMode ? "" : "btn-primary is-active"}" type="button" data-master-runtime-action="set-game-board-vision-mode" data-vision-mode="gm">GM: вся сцена</button>` : ""}
        <button class="btn ${tokenMode ? "btn-primary is-active" : ""}" type="button" data-master-runtime-action="set-game-board-vision-mode" data-vision-mode="token">Зрение токена</button>
      </div>
      <label class="master-runtime-board-vision-observer">
        <span>Наблюдатель</span>
        <select data-master-runtime-vision-observer ${tokenMode ? "" : "disabled"}>
          ${entries.map((entry) => `<option value="${escapeHtml(entry.entry_id || entry.id || "")}" ${String(entry.entry_id || entry.id || "") === String(observerId) ? "selected" : ""}>${escapeHtml(entry.name || "Участник")} • ${escapeHtml(normalizeCombatDisposition(entry) === "hostile" ? "враг" : "союзник")}</option>`).join("")}
        </select>
      </label>
      <label class="master-runtime-board-vision-observer">
        <span>Радиус обзора, фт.</span>
        <input type="number" min="1" step="1" value="${escapeHtml(String(combat.scene.vision_radius_ft))}" data-master-runtime-vision-radius>
      </label>
      <div class="master-runtime-board-vision-summary">
        <strong>${tokenMode ? `Взгляд: ${escapeHtml(vision.observer?.name || "токен")}` : "Режим GM"}</strong>
        <small>${tokenMode
          ? `${safeArray(vision.snapshot?.visibleTargetIds).length} видно • ${safeArray(vision.snapshot?.targets).filter((target) => target.detected && !target.visible).length} обнаружено • ${safeArray(vision.snapshot?.hiddenTargetIds).length} скрыто`
          : "Все токены и объекты сцены видимы без тумана войны."}</small>
      </div>
    </section>`;
}

function renderGameBoardVisionPanel(combat, canManage, vision) {
  const scene = normalizeCombatScene(combat.scene || {});
  if (vision.mode !== "token") {
    return `
      <section class="master-runtime-panel master-runtime-vision-inspector">
        <div class="master-runtime-panel-head"><span>Видимость</span><small>GM</small></div>
        <p class="master-runtime-muted">Сейчас показана вся сцена. Переключись на «Зрение токена», чтобы проверить стены, свет, тёмное зрение и скрытых существ.</p>
      </section>`;
  }
  const targets = safeArray(vision.snapshot?.targets);
  const visible = targets.filter((item) => item.visible);
  const detected = targets.filter((item) => !item.visible && item.detected);
  const hidden = targets.filter((item) => !item.detected);
  const observerSenses = vision.observer?.senses || vision.observer?.combat_profile?.senses || vision.observer?.snapshot?.senses || "";
  return `
    <section class="master-runtime-panel master-runtime-vision-inspector">
      <div class="master-runtime-panel-head"><span>Видимость</span><small>${escapeHtml(vision.observer?.name || "токен")}</small></div>
      <div class="master-runtime-vision-stats">
        <div><small>Видно</small><strong>${visible.length}</strong></div>
        <div><small>Обнаружено</small><strong>${detected.length}</strong></div>
        <div><small>Скрыто</small><strong>${hidden.length}</strong></div>
      </div>
      <p class="master-runtime-muted">Свет сцены: ${escapeHtml(scene.light || "обычный свет")}. Стены и непрозрачные препятствия обрезают маску обзора.</p>
      ${observerSenses ? `<div class="master-runtime-chip-row"><span>${escapeHtml(clampText(observerSenses, 160))}</span></div>` : ""}
      ${vision.error ? `<p class="master-runtime-inline-error">${escapeHtml(vision.error)}</p>` : ""}
      ${detected.length ? `<details><summary>Обнаружены, но не видны (${detected.length})</summary><div class="master-runtime-vision-target-list">${detected.map((item) => `<span>${escapeHtml(safeArray(combat.entries).find((entry) => String(entry.entry_id || entry.id || "") === String(item.targetId || ""))?.name || "Цель")} • ${escapeHtml(item.reason || "позиция известна")}</span>`).join("")}</div></details>` : ""}
      ${canManage && hidden.length ? `<details><summary>Скрыты от наблюдателя (${hidden.length})</summary><div class="master-runtime-vision-target-list">${hidden.map((item) => `<span>${escapeHtml(safeArray(combat.entries).find((entry) => String(entry.entry_id || entry.id || "") === String(item.targetId || ""))?.name || "Цель")}</span>`).join("")}</div></details>` : ""}
    </section>`;
}

const sharedLightNames = { bright:"Яркий свет", dim:"Сумрак", darkness:"Темнота", magical_darkness:"Магическая тьма" };
const surfaceTypes = {
  mud: ["Грязь", "#9e6637", "∴"],
  shallows: ["Мелководье", "#4fc3cb", "∼"],
  water: ["Глубокая вода", "#286ec3", "≈"],
  rapids: ["Бурная вода · Атлетика Сл 15", "#354ab0", "≋"],
};
function sharedDoorLayer(grid,width,height) {
  const size = grid?.grid_size_ft || 5;
  return safeArray(grid?.doors).map(({a:[x,y],b:[u,v],state}) => {
    const open = state === "open";
    const color = open ? "#82e6a3" : state === "locked" ? "#ff9472" : "#ffd485";
    return `<g data-door="${state}" pointer-events="none" transform="translate(${(x+u)*size*50/width} ${(y+v)*size*50/height}) scale(${size*100/width} ${size*100/height}) rotate(${x===u?90:0})">
      <path d="M0 -.48 V.48" stroke="#181522" stroke-width=".2" ${open?'stroke-dasharray=".2 .56"':""}/>
      <path d="M0 -.48 V.48" stroke="${color}" stroke-width=".12" ${open?'stroke-dasharray=".2 .56"':""}/>
      ${state==="locked"?'<circle r=".13" fill="#341522" stroke="#ff9472" stroke-width=".06"/>':""}</g>`;
  }).join("");
}

function itemEffectSelect(state,field) {
  return `<select data-use-source="${field}" aria-label="Эффект предмета"><option value="">Без эффекта</option>
    ${Object.entries(state.item_uses || {}).map(([id,use])=>`<option value="${id}">${escapeHtml(use.label)}${use.rounds?" · "+use.rounds+" р.":""}</option>`).join("")}</select>`;
}

function groundItemLayer(combat,width,height) {
  const size = combat.scene_grid?.grid_size_ft || 5;
  const boxes = safeArray(combat.chests).map(({cell:[x,y],state,rune})=>
    `<g data-chest="${state}" transform="translate(${x*size*100/width} ${y*size*100/height}) scale(${size*100/width} ${size*100/height})">
      <title>Сундук · ${state==="locked"?"заперт":state==="open"?"открыт":"закрыт"}${rune?" · руна":""}</title>
      <rect x="-.38" y="-.25" width=".76" height=".55" rx=".09" fill="#502e22" stroke="${rune?"#ff7667":"#ffcf81"}" stroke-width=".05"/>
      <path d="M-.37 -.05 H.37 M-.24 -.24 V.29 M.24 -.24 V.29" stroke="#e6af59" stroke-width=".05"/>
      ${state==="open"?'<ellipse cy="-.18" rx=".33" ry=".13" fill="#161123"/>':state==="locked"?'<rect x="-.09" y="-.1" width=".18" height=".18" fill="#ffe394"/>':""}</g>`).join("");
  return boxes + safeArray(combat.ground_items).map(({x,y,name,quantity})=>
    `<g data-ground-item transform="translate(${x*100/width} ${y*100/height}) scale(${size*100/width} ${size*100/height})">
      <title>${escapeHtml(name)} ×${quantity}</title>
      <rect x=".12" y=".1" width=".38" height=".35" rx=".06" fill="#362719" stroke="#ffd277" stroke-width=".04"/>
      <path d="M.12 .24 H.5 M.31 .24 V.33" stroke="#ffd277" stroke-width=".05"/></g>`).join("");
}

const zoneStyle = {
  fire:["Огонь","#fc773c","1d6","♨"],
  gas:["Ядовитое облако","#bc94ff","1d4","☠"],
  spring:["Лечение","#55dfaa","1d4","+"]
};

function sharedZones(combat,width,height) {
  const size=combat.scene_grid.grid_size_ft;
  return safeArray(combat.zones).map(({kind,cells,center,remaining})=>{
    const [label,color,dice,mark]=zoneStyle[kind];
    return cells.map(([x,y])=>`<g data-zone="${kind}" transform="translate(${x*size*100/width} ${y*size*100/height}) scale(${size*100/width} ${size*100/height})">
      <title>${label} · ${dice} · ${remaining} р.</title>
      <rect x="-.49" y="-.49" width=".98" height=".98" fill="${color}" fill-opacity=".32" stroke="${color}" stroke-width="${center?.[0]===x&&center?.[1]===y ? .085 : .018}"/>
      <text x="-.43" y="-.12" font-size=".4" fill="white">${mark}</text></g>`).join("");
  }).join("");
}

function sharedRuneLayer(grid,width,height) {
  const size = grid?.grid_size_ft || 5;
  return Object.entries(grid?.traps || {}).map(([cell,trap]) => {
    const [x,y] = cell.split(",").map(Number);
    const cold = trap.kind === "cold";
    return `<g data-rune="${cell}" pointer-events="none" transform="translate(${x*size*100/width} ${y*size*100/height}) scale(${size*100/width} ${size*100/height})">
      <path d="M0 -.46 L.46 0 0 .46 -.46 0Z" fill="#201525" stroke="${cold ? "#84e3ff" : "#ff9654"}" stroke-width=".06"/>
      <text y=".17" font-size=".52" text-anchor="middle" fill="white">${cold ? "❄" : "♨"}</text></g>`;
  }).join("");
}

function sharedSurfaceLayer(grid,width,height) {
  const size = grid?.grid_size_ft || 5;
  return Object.entries(grid?.surfaces || {}).map(([cell,type]) => {
    const [x,y] = cell.split(",").map(Number);
    const [name,color,mark] = surfaceTypes[type];
    return `<g data-surface="${type}" transform="translate(${x*size*100/width} ${y*size*100/height}) scale(${size*100/width} ${size*100/height})">
      <title>${name}</title><rect x="-.5" y="-.5" width="1" height="1" fill="${color}" fill-opacity=".72"/>
      <text x="0" y=".38" font-size=".42" text-anchor="middle" fill="#fff">${mark}</text></g>`;
  }).join("");
}

function sharedElevationLayer(grid, width, height) {
  const size = grid?.grid_size_ft || 5;
  const barriers = safeArray(grid?.blocked_edges).map(([[x,y],[u,v]])=>{
    const a=(x+u)/2,b=(y+v)/2,dx=(y-v)/2,dy=(u-x)/2;
    return `<line x1="${(a-dx)*size*100/width}" y1="${(b-dy)*size*100/height}" x2="${(a+dx)*size*100/width}" y2="${(b+dy)*size*100/height}" class="movement-boundary" stroke="#ff9778" stroke-width="4" vector-effect="non-scaling-stroke"/>`;
  }).join("");
  const edges = safeArray(grid?.climbs).map(({a,b,kind}) => {
    const x = (a[0]+b[0])/2*size/width*100, y = (a[1]+b[1])/2*size/height*100;
    return `<g data-climb-edge="${kind}" transform="translate(${x} ${y}) scale(${size*100/width} ${size*100/height}) rotate(${a[0]===b[0]?0:90})">
      <rect x="-.24" y="-.4" width=".48" height=".8" rx=".08" fill="#15171f" stroke="#cfb37c" stroke-width=".025"/>
      <path d="M-.14 -.32v.64M.14 -.32v.64M-.14 -.2h.28M-.14 0h.28M-.14 .2h.28" stroke="${kind==="ladder"?"#ffe59c":"#ff8b67"}" stroke-width=".06" fill="none"/></g>`;
  }).join("");
  return barriers + Object.entries(grid?.elevations || {}).map(([cell,z]) => {
    const [x,y] = cell.split(",").map(Number);
    const color = z > 0 ? "#eec281" : "#7bcaff";
    return `<g data-elevation="${z}" transform="translate(${x*size*100/width} ${y*size*100/height}) scale(${size*100/width} ${size*100/height})">
      <rect x="-.48" y="-.48" width=".96" height=".96" fill="${color}" fill-opacity=".26" stroke="${color}" stroke-width=".025"/>
      <text x="0" y=".1" font-size=".32" font-weight="700" fill="white" text-anchor="middle" stroke="#181923" stroke-width=".06" paint-order="stroke">${z>0?"+":""}${z}</text></g>`;
  }).join("") + edges;
}

function sharedLightingLayer(lighting, width, height, guides) {
  if (!lighting) return "";
  const colors = {bright:"#ffc65840", dim:"#b693633d", darkness:"#0a153570", magical_darkness:"#27123db0"};
  const bands = lighting.runs.map(([x,y,h,level]) =>
    `<rect x="${100*x/width}" y="${100*y/height}" width="${100*lighting.sample_ft/width}" height="${100*h/height}" fill="${colors[level]}"/>`).join("");
  const rings = safeArray(guides).map(({x,y,bright_ft,dim_ft}) =>
    [bright_ft,dim_ft].map((radius,index) =>
      `<ellipse data-light-radius="${radius}" cx="${100*x/width}" cy="${100*y/height}"
        rx="${100*radius/width}" ry="${100*radius/height}" fill="none" stroke="#ffd076"
        stroke-opacity=".7" stroke-width="1.25" vector-effect="non-scaling-stroke"
        stroke-dasharray="${index ? "4 5" : "none"}"/>`).join("")).join("");
  const lamps = lighting.points.map(([x,y]) =>
    `<ellipse data-shared-lamp cx="${100*x/width}" cy="${100*y/height}" rx="1.15" ry="${1.15*width/height}" fill="#fff3ad" stroke="#fe952b" stroke-width=".45"/>`).join("");
  return `<g pointer-events="none" data-shared-light-layer shape-rendering="crispEdges">${bands}</g>${rings}${lamps}`;
}

function renderSharedVisionMask(projection, width, height) {
  const size = projection.sample_ft;
  const cells = projection.cells.map(([x, y]) =>
    `<rect x="${x / width * 100}" y="${y / height * 100}" width="${size / width * 100}" height="${size / height * 100}" fill="black"></rect>`
  ).join("");
  return `<svg class="master-runtime-vision-overlay-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <defs><mask id="sharedCombatFog">
      <rect x="0" y="0" width="100" height="100" fill="white"></rect>${cells}
    </mask></defs>
    <rect class="master-runtime-vision-fog" x="0" y="0" width="100" height="100" mask="url(#sharedCombatFog)"></rect>
  </svg>${projection.markers.map(({ x, y }) => `
    <span class="master-runtime-map-token is-vision-detected" style="left:${x / width * 100}%;top:${y / height * 100}%"
          aria-label="Известная позиция невидимой цели" title="Позиция известна">?</span>`
  ).join("")}`;
}

function renderSharedGridLines(width, height, step) {
  // Tokens and movement targets sit at integer multiples of the step.
  const lines = [];
  if (!(step > 0) || (width + height) / step > 4096) return "";
  for (let x = step / 2; x < width; x += step) lines.push(`M${x * 100 / width} 0V100`);
  for (let y = step / 2; y < height; y += step) lines.push(`M0 ${y * 100 / height}H100`);
  return `<path class="shared-grid-lines" vector-effect="non-scaling-stroke" d="${lines.join("")}"/>`;
}

function renderCombatSceneMap(combat = {}, { compact = false, canManage = false,
    vision = getGameBoardVisionContext(combat, canManage), sharedFootprints = false, sharedVision = null, sharedSteps = [] } = {}) {
  const scene = normalizeCombatScene(combat.scene || {});
  const entries = safeArray(combat.entries);
  const current = sharedVision ? combat.entries[combat.turn_index] : getCurrentCombatEntry(combat);
  const latestLog = safeArray(combat.log)[0] || {};
  const selectedEntryId = displayText(MASTER_ROOM_STATE.ui.selectedCombatEntryId, "");
  const latestTargetId = displayText(MASTER_ROOM_STATE.ui.selectedCombatTargetId || combat.target_entry_id || combat.last_roll?.target_entry_id || latestLog.target_entry_id, "");
  const visionObserverId = displayText(vision?.observer?.entry_id || vision?.observer?.id, "");
  const width = Math.max(1, safeNumber(scene.width, 120));
  const height = Math.max(1, safeNumber(scene.height, 80));
  const pctX = (value) => clampSceneNumber(value, 0, width) / width * 100;
  const pctY = (value) => clampSceneNumber(value, 0, height) / height * 100;

  const lightLayer = safeArray(scene.light_sources).filter((item) => item.active !== false).map((item) => {
    const brightX = Math.max(.1, safeNumber(item.bright_radius_ft, 20) / width * 100);
    const brightY = Math.max(.1, safeNumber(item.bright_radius_ft, 20) / height * 100);
    const dimX = Math.max(brightX, safeNumber(item.dim_radius_ft, 40) / width * 100);
    const dimY = Math.max(brightY, safeNumber(item.dim_radius_ft, 40) / height * 100);
    return `
      <g class="master-runtime-scene-object master-runtime-light-object" data-scene-object-type="light" data-scene-object-id="${escapeHtml(item.id)}">
        <ellipse class="dim" cx="${pctX(item.x).toFixed(2)}" cy="${pctY(item.y).toFixed(2)}" rx="${dimX.toFixed(2)}" ry="${dimY.toFixed(2)}"></ellipse>
        <ellipse class="bright" cx="${pctX(item.x).toFixed(2)}" cy="${pctY(item.y).toFixed(2)}" rx="${brightX.toFixed(2)}" ry="${brightY.toFixed(2)}"></ellipse>
        <circle class="handle" cx="${pctX(item.x).toFixed(2)}" cy="${pctY(item.y).toFixed(2)}" r="1.15"></circle>
      </g>`;
  }).join("");

  const darknessLayer = safeArray(scene.zones).filter((item) => /darkness|тьм/i.test(displayText(item.type, ""))).map((item) => `
    <rect class="master-runtime-scene-object master-runtime-darkness-object" data-scene-object-type="zone" data-scene-object-id="${escapeHtml(item.id)}"
      x="${pctX(item.x).toFixed(2)}" y="${pctY(item.y).toFixed(2)}"
      width="${Math.max(.5, safeNumber(item.width, 5) / width * 100).toFixed(2)}"
      height="${Math.max(.5, safeNumber(item.height, 5) / height * 100).toFixed(2)}" rx="1.5"></rect>`).join("");

  const obstacleLayer = safeArray(scene.obstacles).map((item) => `
    <rect class="master-runtime-scene-object master-runtime-obstacle-object cover-${escapeHtml(item.cover || "half")}" data-scene-object-type="obstacle" data-scene-object-id="${escapeHtml(item.id)}"
      x="${pctX(item.x).toFixed(2)}" y="${pctY(item.y).toFixed(2)}"
      width="${Math.max(.5, safeNumber(item.width, 5) / width * 100).toFixed(2)}"
      height="${Math.max(.5, safeNumber(item.height, 5) / height * 100).toFixed(2)}" rx="1"></rect>`).join("");

  const wallLayer = safeArray(scene.walls).map((item) => `
    <line class="master-runtime-scene-object master-runtime-wall-object${item.blocks_vision===false ? " permeable" : ""}" data-scene-object-type="wall" data-scene-object-id="${escapeHtml(item.id)}"
      x1="${pctX(item.x1).toFixed(2)}" y1="${pctY(item.y1).toFixed(2)}"
      x2="${pctX(item.x2).toFixed(2)}" y2="${pctY(item.y2).toFixed(2)}"></line>`).join("");

  const draft = MASTER_ROOM_STATE.ui.gameBoardDraft;
  const draftLayer = !compact && canManage && draft?.start
    ? `<g class="scene-preview">${scenePreview(scene,draft)}</g>` : "";

  const tokens = entries.map((entry, index) => {
    const token = snapScenePosition(normalizeCombatSceneToken(entry, index, entry.type), scene);
    const footprintCells = getCombatEntryFootprintCells(entry);
    const sharedSide = sharedFootprints ? footprintCells * getSceneGridSize(scene) : 0;
    const offset = sharedFootprints ? (footprintCells - 1) * getSceneGridSize(scene) / 2 : 0;
    const xPct = pctX(token.x + offset);
    const yPct = pctY(token.y + offset);
    const occupiedStyle = sharedSide && footprintCells > 1
      ? `width:${sharedSide / width * 100}%;height:${sharedSide / height * 100}%;border-radius:8px`
      : "";
    const stateClass = isDeadEnemyCombatEntry(entry) ? "dead" : displayText(entry.status, "ready").toLowerCase();
    const isCurrent = String(entry.entry_id || "") === String(current?.entry_id || "");
    const isTarget = latestTargetId && String(entry.entry_id || "") === String(latestTargetId);
    const isSelected = selectedEntryId && String(entry.entry_id || "") === String(selectedEntryId);
    const focusClass = isCurrent ? "is-current-turn" : isTarget ? "is-current-target" : isSelected ? "is-selected-combatant" : "is-muted-turn";
    const hiddenClass = token.hidden || (!canManage && !token.visible_to_players) ? "is-hidden" : "";
    const sideClass = getCombatSideClass(entry);
    const entryId = String(entry.entry_id || entry.id || "");
    const carryingLight = sharedFootprints && canManage && safeArray(combat.scene_grid?.lights).some(src => src.carrier_id === entryId);
    const isVisionObserver = vision?.mode === "token" && entryId === String(visionObserverId || "");
    const visionResult = vision?.mode === "token" && !isVisionObserver ? vision.resultById.get(entryId) : null;
    if (!isVisionObserver && !canManage && (token.hidden || !token.visible_to_players)) return "";
    if (!isVisionObserver && vision?.mode === "token" && !visionResult?.visible) {
      const positionRevealed = token.revealed || token.known_position ||
        token.detected_by.some((item) => String(item?.entry_id || item?.id || item) === visionObserverId);
      if (!visionResult?.detected || !(positionRevealed || visionResult.senseUsed === "tremorsense")) return "";
      return `<span class="master-runtime-map-token is-vision-detected"
        style="left:${xPct.toFixed(2)}%;top:${yPct.toFixed(2)}%"
        aria-label="Известная позиция невидимой цели" title="Позиция известна, цель не видна">?</span>`;
    }
    const conditions = safeArray(entry.condition_keys);
    const aura = !sharedFootprints ? "" :
      conditions.includes("invisible") ? "invisible" :
      conditions.some(key=>["stunned","paralyzed","unconscious","surprised"].includes(key)) ? "disabled" :
      conditions.includes("poisoned") ? "poison" :
      safeArray(entry.debuffs).length ? "debuff" : safeArray(entry.buffs).length ? "buff" : "";
    const visionClass = isVisionObserver ? "is-vision-observer" : vision?.mode === "token" ? "is-vision-visible" : "";
    return `
      <button class="master-runtime-map-token ${escapeHtml(sideClass)} ${escapeHtml(stateClass)} ${focusClass} ${hiddenClass} ${visionClass}"
        type="button"
        style="left:${xPct.toFixed(2)}%;top:${yPct.toFixed(2)}%;--master-token-size:${Math.min(74, 30 * footprintCells)}px;${occupiedStyle}"
        data-aura="${aura}" data-footprint-cells="${footprintCells}"
        title="${escapeHtml(entry.name || "Участник")} • ${isCurrent ? "текущий ход • " : ""}${isTarget ? "цель • " : ""}клетка X${escapeHtml(String(Math.round(token.x)))} Y${escapeHtml(String(Math.round(token.y)))} • размер ${footprintCells}×${footprintCells}${carryingLight ? " • несёт свет" : ""} • высота ${escapeHtml(String(token.z || 0))}"
        data-master-runtime-map-token-entry="${escapeHtml(entry.entry_id || "")}"
        data-master-runtime-focus-combatant="${escapeHtml(entry.entry_id || "")}">
        ${sharedFootprints && entry.portrait_url ? renderAvatar(entry.portrait_url,entry.name,"board-face") : `<span>${sceneTokenInitial(entry)}</span>`}
      </button>
      ${sharedFootprints ? `<span class="field-name" style="left:${xPct}%;top:${yPct}%;--feet:${sharedSide / height * 50}%">${escapeHtml(entry.name || "Участник")}</span>` : ""}`;
  }).join("");

  const bg = scene.map_url
    ? `style="background-image: linear-gradient(rgba(3, 10, 14, .35), rgba(3, 10, 14, .68)), url('${escapeHtml(scene.map_url)}')"`
    : "";
  const editorAttrs = !compact && canManage
    ? `data-master-runtime-board-map="1" data-scene-width="${escapeHtml(String(width))}" data-scene-height="${escapeHtml(String(height))}" data-board-tool="${escapeHtml(MASTER_ROOM_STATE.ui.gameBoardTool || "select")}"`
    : "";
  return `
    <div class="master-runtime-scene-map ${(sharedFootprints && combat.scene_grid?.backdrop === "river-fort") || scene.map_url === "/static/images/river-fort.png" ? "river-fort" : ""} ${compact ? "compact" : "full"} ${scene.grid_enabled ? "has-grid" : ""} ${!compact && canManage ? "is-board-editor" : ""} ${sharedVision || vision?.mode === "token" ? "is-token-vision" : "is-gm-vision"}" ${editorAttrs} ${bg}>
      <svg class="master-runtime-scene-geometry-svg" ${sharedFootprints ? 'style="overflow:hidden"' : ""} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        ${sharedFootprints ? sharedLightingLayer(combat.lighting,width,height,canManage ? combat.scene_grid?.lights : []) : lightLayer}${darknessLayer}${sharedFootprints ? sharedSurfaceLayer(combat.scene_grid,width,height) + sharedElevationLayer(combat.scene_grid,width,height) + sharedZones(combat,width,height) + sharedRuneLayer(combat.scene_grid,width,height) + sharedDoorLayer(combat.scene_grid,width,height) + groundItemLayer(combat,width,height) + objectLayer(combat.scene_grid) : ""}${obstacleLayer}${wallLayer}${draftLayer}
        ${sharedFootprints && scene.grid_enabled ? renderSharedGridLines(width, height, getSceneGridSize(scene)) : ""}
      </svg>
      ${sharedVision ? renderSharedVisionMask(sharedVision, width, height) : renderGameBoardVisionOverlay(vision, scene)}
      ${sharedSteps.length ? `<div class="shared-map-steps" aria-label="Соседние клетки">
        ${sharedSteps.map(({x,y,direction,label}) => `<button class="shared-map-step" type="button"
          style="left:${pctX(x)}%;top:${pctY(y)}%;" data-shared-map-step="${direction}" data-cell-x="${x}" data-cell-y="${y}"
          aria-label="Маршрут: ${label}" title="Маршрут: ${label}"><span aria-hidden="true"></span></button>`).join("")}
      </div>` : ""}
      <svg class="master-runtime-route-preview-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <line data-master-runtime-route-line x1="0" y1="0" x2="0" y2="0"></line>
        <circle data-master-runtime-route-end cx="0" cy="0" r="1.6"></circle>
      </svg>
      <div class="master-runtime-route-preview-card" data-master-runtime-route-card hidden></div>
      ${!compact ? `<div class="master-runtime-map-target-feedback" data-master-map-target-feedback role="status" hidden></div>` : ""}
      <div class="master-runtime-scene-map-meta">
        <strong>${escapeHtml(scene.map_name || "Карта сцены")}</strong>
        <small>${escapeHtml(String(scene.grid_size_ft || 5))} фт. • ${escapeHtml(sharedFootprints ? sharedLightNames[combat.scene_grid?.ambient_light || "bright"] : scene.light || "свет")} • ${vision?.mode === "token" ? `взгляд: ${escapeHtml(vision.observer?.name || "токен")}` : sharedVision ? "обзор персонажа" : canManage ? "вид GM" : "вид игрока"}</small>
      </div>
      ${tokens || `<div class="master-runtime-scene-map-empty">Участники появятся здесь после старта боя.</div>`}
    </div>`;
}

function renderCombatSceneMiniPanel(table, canManage = false) {
  const combat = normalizeCombat(table?.combat, table);
  const scene = normalizeCombatScene(combat.scene, table);
  return `
    <section class="master-runtime-panel master-runtime-scene-mini-panel">
      <div class="master-runtime-panel-head"><span>Мини-карта сцены</span><small>${escapeHtml(scene.visibility_mode || "party")}</small></div>
      ${renderCombatSceneMap(combat, { compact: true, canManage })}
      <div class="master-runtime-scene-legend">
        <span>● игрок/LSS</span><span>◆ враг</span><span>◎ текущий ход</span><span>✕ выбыл</span>
      </div>
      <p class="master-runtime-muted">Позиция, видимость, высота и укрытие. Движение хода ниже уже двигает токен и тратит movement.</p>
    </section>
  `;
}


function getLatestCombatTargetId(combat = {}) {
  const latestLog = safeArray(combat.log)[0] || {};
  return displayText(MASTER_ROOM_STATE.ui.selectedCombatTargetId || combat.target_entry_id || combat.last_roll?.target_entry_id || latestLog.target_entry_id, "");
}

function getSelectedCombatEntry(table = null) {
  const combat = normalizeCombat(table?.combat, table);
  const entries = safeArray(combat.entries);
  if (!entries.length) return null;
  const selectedId = MASTER_ROOM_STATE.ui.selectedCombatEntryId || getLatestCombatTargetId(combat);
  return entries.find((entry) => String(entry.entry_id || "") === String(selectedId || "")) || getCurrentCombatEntry(combat) || entries[0] || null;
}

function renderCombatSelectedPanel(table, canManage = false) {
  const combat = normalizeCombat(table?.combat, table);
  const entries = safeArray(combat.entries);
  const current = getCurrentCombatEntry(combat);
  const targetId = getLatestCombatTargetId(combat);
  const entry = getSelectedCombatEntry(table);
  if (!entry) {
    return `
      <section class="master-runtime-panel master-runtime-selected-combat-panel">
        <div class="master-runtime-panel-head"><span>Выбор сцены</span><small>нет токена</small></div>
        <p class="master-runtime-muted">Кликни токен на карте или добавь участника боя.</p>
      </section>
    `;
  }
  const token = snapScenePosition(normalizeCombatSceneToken(entry, entries.indexOf(entry), entry.type), normalizeCombatScene(combat.scene, table));
  const isCurrent = String(entry.entry_id || "") === String(current?.entry_id || "");
  const isTarget = targetId && String(entry.entry_id || "") === String(targetId);
  const summary = entry.source_kind === "bestiary" || entry.entity_kind === "enemy" ? buildBestiaryCombatSummary(entry.snapshot || entry.bestiary_summary || entry) : null;
  const attacks = safeArray(entry.attacks || summary?.attacks).slice(0, 3);
  const conditions = safeArray(entry.conditions || entry.buffs || entry.effects).slice(0, 5);
  const resolvedProfile = entry.combat_profile && typeof entry.combat_profile === "object" ? entry.combat_profile : {};
  const resolvedFinal = resolvedProfile.final || {};
  const armorSources = safeArray(resolvedProfile.armor?.sources).slice(0, 5);
  const profileChips = [
    entry.proficiency_bonus ? `Мастерство +${entry.proficiency_bonus}` : "",
    resolvedFinal.spell_attack ? `Спелл ${resolvedFinal.spell_attack > 0 ? "+" : ""}${resolvedFinal.spell_attack}` : "",
    resolvedFinal.spell_save_dc ? `Сл ${resolvedFinal.spell_save_dc}` : "",
    entry.attacks_per_action > 1 ? `${entry.attacks_per_action} атаки/действие` : "",
  ].filter(Boolean);
  const lssReadiness = entry?.lss_readiness && typeof entry.lss_readiness === "object"
    ? entry.lss_readiness
    : (resolvedProfile.readiness || null);
  const spellSlots = normalizeMasterRuntimeSpellSlots(entry.spell_slots);
  const spellSlotChips = spellSlots.map((slot) => `${slot.level} круг ${slot.remaining}/${slot.total}`);
  const pactMagic = entry.pact_magic && typeof entry.pact_magic === "object" ? entry.pact_magic : null;
  const spellcastingProfiles = safeArray(entry.spellcasting_profiles || entry.spellcasting?.classes);
  const progressionChips = safeArray(entry.class_progression).map((row) => `${displayText(row.class_name, row.class_id)} ${Math.max(1, safeNumber(row.level, 1))}${row.subclass_name ? ` • ${row.subclass_name}` : ""}`);
  const runtimeEffects = [...safeArray(entry.buffs), ...safeArray(entry.debuffs)].filter((item) => item && typeof item === "object").slice(0, 8);
  const concentrationLabel = entry.concentration?.spell_name || entry.concentration?.name || "";
  return `
    <section class="master-runtime-panel master-runtime-selected-combat-panel" data-master-runtime-selected-combat="${escapeHtml(entry.entry_id || "")}">
      <div class="master-runtime-panel-head">
        <span>Выбрано</span>
        <small>${escapeHtml(isCurrent ? "текущий ход" : isTarget ? "цель" : getEntityKindLabelForMaster(entry))}</small>
      </div>
      <div class="master-runtime-selected-combat-head">
        <div class="master-runtime-selected-combat-avatar">${renderAvatar(entry.portrait_url, entry.name, "master-runtime-row-avatar")}</div>
        <div>
          <strong>${escapeHtml(entry.name || "Участник")}</strong>
          <small>${escapeHtml(getEntityKindLabelForMaster(entry))}${entry.source_kind ? ` • ${escapeHtml(entry.source_kind)}` : ""}</small>
        </div>
      </div>
      <div class="master-runtime-selected-combat-stats">
        <div><small>КД</small><strong>${escapeHtml(String(entry.ac || 10))}</strong></div>
        <div><small>HP</small><strong>${escapeHtml(String(entry.hp_current || 0))}/${escapeHtml(String(entry.hp_max || 0))}</strong></div>
        <div><small>Скорость</small><strong>${escapeHtml(String(entry.speed || 30))} фт.</strong></div>
        <div><small>Позиция</small><strong>X${escapeHtml(String(Math.round(token.x)))} Y${escapeHtml(String(Math.round(token.y)))} Z${escapeHtml(String(Math.round(token.z || 0)))}</strong></div>
      </div>
      ${attacks.length ? `<div class="master-runtime-selected-combat-chips">${attacks.map((item) => `<span>${escapeHtml(clampText(item, 80))}</span>`).join("")}</div>` : ""}
      ${conditions.length ? `<div class="master-runtime-selected-combat-chips muted">${conditions.map((item) => `<span>${escapeHtml(displayText(item?.name || item?.label || item, ""))}</span>`).join("")}</div>` : `<p class="master-runtime-muted small">Состояния/бафы не указаны.</p>`}
      ${runtimeEffects.length ? `<div class="master-runtime-selected-combat-chips muted">${runtimeEffects.map((item) => `<span>${escapeHtml(`${displayText(item.name, "Эффект")}${safeNumber(item.remaining_rounds, 0) > 0 ? ` • ${item.remaining_rounds} р.` : ""}`)}</span>`).join("")}</div>` : ""}
      ${profileChips.length ? `<div class="master-runtime-selected-combat-chips">${profileChips.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div>` : ""}
      ${lssReadiness ? `<div class="master-runtime-selected-combat-chips"><span>${escapeHtml(getMasterLssReadinessLabel(lssReadiness))}</span><span>${escapeHtml(entry.lss_bridge_mode === "compiled" ? "compiled LSS" : "legacy LSS")}</span></div>` : ""}
      ${progressionChips.length > 1 ? `<div class="master-runtime-selected-combat-chips">${progressionChips.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div>` : ""}
      ${spellcastingProfiles.length ? `<div class="master-runtime-selected-combat-chips muted">${spellcastingProfiles.map((row) => `<span>${escapeHtml(`${displayText(row.class_name, row.class_id)} • ${String(row.ability || "—").toUpperCase()} • атака ${safeNumber(row.attack_bonus, 0) >= 0 ? "+" : ""}${safeNumber(row.attack_bonus, 0)} • Сл ${safeNumber(row.save_dc, 0)}`)}</span>`).join("")}</div>` : ""}
      ${spellSlotChips.length ? `<div class="master-runtime-selected-combat-chips">${spellSlotChips.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div>` : ""}
      ${pactMagic?.total ? `<div class="master-runtime-selected-combat-chips"><span>${escapeHtml(`Магия договора • ${pactMagic.remaining}/${pactMagic.total} яч. ${pactMagic.slot_level || pactMagic.level} круга • короткий отдых`)}</span></div>` : ""}
      ${safeArray(entry.class_resources).length ? `<details class="master-runtime-selected-combat-breakdown"><summary>Ресурсы классов • ${escapeHtml(String(entry.class_resources.length))}</summary><div>${safeArray(entry.class_resources).map((resource) => `<p><span>${escapeHtml(`${displayText(resource.source_class_name, "Класс")} • ${displayText(resource.label || resource.key, "Ресурс")}`)}</span><strong>${escapeHtml(getMasterClassResourceDisplay(resource))}</strong></p>`).join("")}</div></details>` : ""}
      ${concentrationLabel ? `<p class="master-runtime-muted small"><strong>Концентрация:</strong> ${escapeHtml(concentrationLabel)}</p>` : ""}
      ${armorSources.length ? `
        <details class="master-runtime-selected-combat-breakdown">
          <summary>Расчёт КД и профиля</summary>
          <div>${armorSources.map((item) => `<p><span>${escapeHtml(item.label || "Источник")}</span><strong>${item.additive && safeNumber(item.value, 0) > 0 ? "+" : ""}${escapeHtml(String(item.value ?? ""))}</strong></p>`).join("")}</div>
          ${safeArray(resolvedProfile.warnings).length ? `<small>${escapeHtml(safeArray(resolvedProfile.warnings).join(" • "))}</small>` : ""}
        </details>
      ` : ""}
      <div class="master-runtime-selected-combat-actions">
        <button class="btn" type="button" data-master-runtime-action="set-combat-selected" data-entry-id="${escapeHtml(entry.entry_id || "")}">Фокус</button>
        <button class="btn" type="button" data-master-runtime-action="set-combat-target" data-entry-id="${escapeHtml(entry.entry_id || "")}" ${isCurrent ? "disabled" : ""}>Сделать целью</button>
        ${canManage ? `<button class="btn" type="button" data-master-runtime-action="set-combat-turn-entry" data-entry-id="${escapeHtml(entry.entry_id || "")}">Ход сюда</button>` : ""}
      </div>
      <p class="master-runtime-muted small">Эта плашка меняется от выбранного токена. Пул монстров и редактор сцены ниже не должны быть главным боевым фокусом.</p>
    </section>
  `;
}

function getEntityKindLabelForMaster(entry = {}) {
  const raw = displayText(entry.entity_kind || entry.entry_type || entry.type, "").toLowerCase();
  if (raw === "enemy") return "Враг";
  if (raw === "npc") return "NPC";
  if (raw === "ally") return "Союзник";
  return "Персонаж";
}

function getCurrentCombatEntry(combat = {}) {
  const entries = safeArray(combat.entries);
  if (!entries.length) return null;
  const index = Math.max(0, Math.min(entries.length - 1, safeNumber(combat.turn_index, 0)));
  return entries[index] || entries[0] || null;
}

function canControlCombatEntry(table, entry, canManage = false) {
  if (!entry) return false;
  if (canManage) return true;
  if (entry.type === "enemy" || entry.entity_kind === "enemy") return false;
  const member = getCurrentMember(table);
  const user = getCurrentUser();
  const keys = [
    String(member?.id || ""),
    String(member?.user_id || ""),
    String(member?.email || ""),
    String(member?.nickname || ""),
    String(member?.selected_character_name || ""),
    String(user?.id || ""),
    String(user?.email || ""),
    String(user?.nickname || ""),
  ].filter(Boolean);
  return keys.includes(String(entry.membership_id || "")) || keys.includes(String(entry.player_name || "")) || keys.includes(String(entry.name || ""));
}

function movementDirectionLabel(direction = "") {
  return ({
    n: "север", s: "юг", e: "восток", w: "запад",
    ne: "северо-восток", nw: "северо-запад", se: "юго-восток", sw: "юго-запад",
    up: "вверх", down: "вниз",
  })[String(direction || "").toLowerCase()] || "движение";
}

function getMovementDelta(direction = "e", distance = 5) {
  const step = Math.max(0, safeNumber(distance, 5));
  const key = String(direction || "e").toLowerCase();
  const deltas = {
    n: { x: 0, y: -step, z: 0 },
    s: { x: 0, y: step, z: 0 },
    e: { x: step, y: 0, z: 0 },
    w: { x: -step, y: 0, z: 0 },
    ne: { x: step, y: -step, z: 0 },
    nw: { x: -step, y: -step, z: 0 },
    se: { x: step, y: step, z: 0 },
    sw: { x: -step, y: step, z: 0 },
    up: { x: 0, y: 0, z: step },
    down: { x: 0, y: 0, z: -step },
  };
  return deltas[key] || deltas.e;
}


function buildMovementPreview(table, payload = {}) {
  const combat = normalizeCombat(table?.combat, table);
  const scene = normalizeCombatScene(combat.scene, table);
  const entries = safeArray(combat.entries);
  const fallbackEntry = getCurrentCombatEntry(combat);
  const entry = entries.find((item) => String(item.entry_id) === String(payload.entryId || payload.entry_id || "")) || fallbackEntry;
  if (!entry) return null;

  const requestedDistance = Math.max(1, safeNumber(payload.distance, scene.grid_size_ft || 5));
  const rawDistance = snapMovementDistance(requestedDistance, scene);
  const direction = displayText(payload.direction, "e").toLowerCase();
  const rule = getMovementRuleState(entry, scene);
  const freeMove = Boolean(payload.freeMove || payload.free_move);
  const cost = getMovementCost(rawDistance, rule, direction);
  const delta = getMovementDelta(direction, rawDistance);
  const token = snapScenePosition(normalizeCombatSceneToken(entry, 0, entry.type), scene);
  const from = {
    x: token.x,
    y: token.y,
    z: token.z,
  };
  const unclampedTo = snapScenePosition({
    x: safeNumber(token.x, 0) + delta.x,
    y: safeNumber(token.y, 0) + delta.y,
    z: safeNumber(token.z, 0) + delta.z,
  }, scene);
  const to = {
    x: clampSceneNumber(unclampedTo.x, 0, scene.width),
    y: clampSceneNumber(unclampedTo.y, 0, scene.height),
    z: unclampedTo.z,
  };
  const boundaryBlocked = direction !== "up" && direction !== "down" && to.x === from.x && to.y === from.y;
  const collision = findCombatSceneCollision(entries, entry, to, scene);
  const resourceOk = freeMove || (!rule.hardStop && cost <= rule.movementRemaining && isEligibleCombatTurn(entry));
  const ok = resourceOk && !boundaryBlocked && !collision;
  let message = `${entry.name || "Участник"}: ${movementDirectionLabel(direction)} ${rawDistance} фт. • ${cost} фт. • после шага ${Math.max(0, rule.movementRemaining - cost)} из ${rule.movementTotal} фт.`;
  if (ok && !freeMove && !rule.disengaged) {
    const threats = previewMovementThreats(combat, entry, token, direction, rawDistance);
    if (threats.length) {
      const names = canManageTable(table) ? threats.join(", ") : "";
      message += names ? ` · возможна атака по возможности (${names})` : " · возможна атака по возможности";
    }
  }
  if (requestedDistance !== rawDistance) message += ` • шаг привязан к сетке ${getSceneGridSize(scene)} фт.`;
  if (freeMove) message = `${entry.name || "Участник"}: ${movementDirectionLabel(direction)} ${rawDistance} фт. • GM-перестановка без траты движения`;
  if (rule.hardStop && !freeMove) message = rule.reasons[0] || "Движение заблокировано состоянием";
  else if (cost > rule.movementRemaining && !freeMove) message = `Не хватает движения: нужно ${cost} фт., осталось ${rule.movementRemaining} фт.`;
  else if (boundaryBlocked) message = "Дальше край карты: токен остаётся в текущей клетке";
  else if (collision) message = `Клетка занята: ${collision.name || "другой участник"}. Токены не могут стоять друг на друге.`;

  return {
    entryId: entry.entry_id || "",
    entryName: entry.name || "Участник",
    direction,
    directionLabel: movementDirectionLabel(direction),
    requestedDistance,
    distance: rawDistance,
    cost,
    remaining: rule.movementRemaining,
    total: rule.movementTotal,
    freeMove,
    ok,
    message,
    collisionEntryId: collision?.entry_id || "",
    collisionName: collision?.name || "",
    from,
    to,
    fromPct: { x: from.x / Math.max(1, scene.width) * 100, y: from.y / Math.max(1, scene.height) * 100 },
    toPct: { x: to.x / Math.max(1, scene.width) * 100, y: to.y / Math.max(1, scene.height) * 100 },
  };
}

function updateMovementPreviewDom(root, preview) {
  if (!root || !preview) return;
  root.querySelectorAll(".master-runtime-scene-map").forEach((map) => {
    const line = map.querySelector("[data-master-runtime-route-line]");
    const end = map.querySelector("[data-master-runtime-route-end]");
    const card = map.querySelector("[data-master-runtime-route-card]");
    if (!line || !end || !card) return;
    line.setAttribute("x1", String(preview.fromPct.x));
    line.setAttribute("y1", String(preview.fromPct.y));
    line.setAttribute("x2", String(preview.toPct.x));
    line.setAttribute("y2", String(preview.toPct.y));
    end.setAttribute("cx", String(preview.toPct.x));
    end.setAttribute("cy", String(preview.toPct.y));
    card.hidden = false;
    card.textContent = preview.message;
    card.style.left = `${Math.max(4, Math.min(82, preview.toPct.x))}%`;
    card.style.top = `${Math.max(8, Math.min(82, preview.toPct.y))}%`;
    map.classList.toggle("has-route-preview", true);
    map.classList.toggle("route-preview-bad", !preview.ok);
  });

  const status = root.querySelector("[data-master-runtime-move-preview-status]");
  if (status) {
    status.hidden = false;
    status.textContent = preview.message;
    status.classList.toggle("bad", !preview.ok);
  }
}

function clearMovementPreviewDom(root) {
  if (!root) return;
  root.querySelectorAll(".master-runtime-scene-map").forEach((map) => {
    const card = map.querySelector("[data-master-runtime-route-card]");
    if (card) {
      card.hidden = true;
      card.textContent = "";
    }
    map.classList.remove("has-route-preview", "route-preview-bad");
  });
  const status = root.querySelector("[data-master-runtime-move-preview-status]");
  if (status) {
    status.hidden = true;
    status.textContent = "";
    status.classList.remove("bad");
  }
}

function confirmMasterAction(message = "Подтвердить действие?") {
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm(message);
}

function confirmMovementPreview(preview) {
  if (!preview) return false;
  return confirmMasterAction(`${preview.ok ? "Подтвердить движение" : "Движение невозможно"}\n\n${preview.message}\n\nОткуда: X${Math.round(preview.from.x)} Y${Math.round(preview.from.y)} Z${Math.round(preview.from.z || 0)}\nКуда: X${Math.round(preview.to.x)} Y${Math.round(preview.to.y)} Z${Math.round(preview.to.z || 0)}`);
}

function combatPayloadConfirmText(table, payload = {}) {
  const combat = normalizeCombat(table?.combat, table);
  const actor = safeArray(combat.entries).find((entry) => String(entry.entry_id) === String(payload.entry_id || payload.actor_entry_id || "")) || combat.entries?.[combat.turn_index] || {};
  const target = safeArray(combat.entries).find((entry) => String(entry.entry_id) === String(payload.target_entry_id || "")) || {};
  const type = displayText(payload.action_type || payload.event_type, "действие");
  const lines = [
    `Участник: ${payload.actor_name || actor.name || "—"}`,
    target?.name || payload.target_name ? `Цель: ${payload.target_name || target.name}` : "Цель: —",
    `Тип: ${type}`,
    payload.reason ? `Описание: ${payload.reason}` : "",
    payload.damage ? `Урон/леч.: ${payload.damage}` : "",
    payload.dice ? `Куб: ${payload.dice}` : "",
  ].filter(Boolean);
  return `Подтвердить действие?\n\n${lines.join("\n")}`;
}

function hpPatchConfirmText(table, entryId, delta, type = "damage") {
  const combat = normalizeCombat(table?.combat, table);
  const entry = safeArray(combat.entries).find((item) => String(item.entry_id) === String(entryId));
  if (!entry) return "Подтвердить изменение HP?";
  const current = safeNumber(entry.hp_current, 0);
  const max = safeNumber(entry.hp_max, current || 1);
  const next = Math.max(0, Math.min(max, current + delta));
  const label = type === "heal" ? "лечение" : "урон";
  return `Подтвердить ${label}?\n\nЦель: ${entry.name || "—"}\nHP: ${current}/${max} → ${next}/${max}\nИзменение: ${delta > 0 ? "+" : ""}${delta}`;
}

function getCombatFeatureRulesText(entry = {}) {
  const fragments = [];
  const push = (value) => {
    if (value === null || value === undefined || value === "") return;
    if (Array.isArray(value)) return value.forEach(push);
    if (typeof value === "object") {
      push(value.name || value.title || value.label);
      push(value.text || value.description || value.summary || value.source_text);
      return;
    }
    fragments.push(displayText(value, ""));
  };
  push(entry.features);
  push(entry.traits);
  push(entry.bonus_actions);
  push(entry.snapshot?.traits);
  push(entry.snapshot?.bonus_actions);
  push(entry.bestiary_summary?.traits);
  push(entry.class_name);
  return fragments.join(" ").toLowerCase().replace(/ё/g, "е");
}

function getBonusMovementOptions(entry = {}) {
  const text = getCombatFeatureRulesText(entry);
  const cunningAction = /хитрое действие|cunning action/.test(text);
  const nimbleEscape = /ловкий побег|проворный побег|nimble escape/.test(text);
  // Шаг ветра намеренно не включаем автоматически: он расходует Ки, а общий
  // resource engine ещё не подключён. Иначе кнопка позволила бы использовать
  // классовую способность бесплатно.
  return {
    dash: cunningAction,
    disengage: cunningAction || nimbleEscape,
    dashReason: cunningAction ? "Хитрое действие" : "",
    disengageReason: cunningAction ? "Хитрое действие" : nimbleEscape ? "Ловкий побег" : "",
  };
}

function renderCombatMovementPanel(table, canManage = false) {
  const combat = normalizeCombat(table?.combat, table);
  const scene = normalizeCombatScene(combat.scene, table);
  const entry = getCurrentCombatEntry(combat);
  if (!entry) {
    return `
      <section class="master-runtime-panel master-runtime-movement-panel">
        <div class="master-runtime-panel-head"><span>Движение</span><small>нет инициативы</small></div>
        <p class="master-runtime-muted">Сначала собери инициативу, создай сцену или добавь монстра из Бестиария.</p>
      </section>
    `;
  }

  const token = normalizeCombatSceneToken(entry, 0, entry.type);
  const turn = normalizeMasterTurnResources(entry, entry.speed);
  const rule = getMovementRuleState(entry, scene);
  const step = Math.max(1, safeNumber(scene.grid_size_ft, 5));
  const previewCost = getMovementCost(step, rule, "e");
  const allowed = canControlCombatEntry(table, entry, canManage) && isEligibleCombatTurn(entry) && !rule.hardStop;
  const disabled = allowed ? "" : "disabled";
  const canAction = allowed && turn.action_available;
  const bonusMovement = getBonusMovementOptions(entry);
  const canBonusDash = allowed && turn.bonus_action_available && bonusMovement.dash;
  const canBonusDisengage = allowed && turn.bonus_action_available && bonusMovement.disengage;
  const canStand = allowed && rule.hasProne && rule.movementRemaining >= Math.ceil(Math.max(rule.effectiveSpeed || rule.baseSpeed || step, step) / 2);
  const directionButtons = [
    ["nw", "↖"], ["n", "↑"], ["ne", "↗"],
    ["w", "←"], ["stay", "●"], ["e", "→"],
    ["sw", "↙"], ["s", "↓"], ["se", "↘"],
  ].map(([dir, label]) => dir === "stay"
    ? `<span class="master-runtime-move-center">${label}</span>`
    : `<button class="btn master-runtime-move-btn" type="button" title="Наведи — покажу маршрут и стоимость. Клик — подтверждение движения." data-master-runtime-action="move-combat-token" data-move-dir="${dir}" data-entry-id="${escapeHtml(entry.entry_id)}" ${disabled}>${label}</button>`
  ).join("");

  const reasons = rule.reasons.length
    ? `<div class="master-runtime-move-rule-reasons">${rule.reasons.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div>`
    : `<div class="master-runtime-move-rule-reasons"><span>обычное движение</span></div>`;

  return `
    <section class="master-runtime-panel master-runtime-movement-panel">
      <div class="master-runtime-panel-head"><span>Движение хода</span><small>${escapeHtml(entry.name || "участник")}</small></div>
      <div class="master-runtime-movement-status">
        <div><small>Осталось</small><strong>${escapeHtml(String(rule.movementRemaining))}/${escapeHtml(String(rule.movementTotal))} фт.</strong></div>
        <div><small>Скорость</small><strong>${escapeHtml(String(rule.effectiveSpeed))} фт. <small>из ${escapeHtml(String(rule.baseSpeed))}</small></strong></div>
        <div><small>Позиция</small><strong>X${escapeHtml(String(Math.round(token.x)))} Y${escapeHtml(String(Math.round(token.y)))} Z${escapeHtml(String(Math.round(token.z || 0)))}</strong></div>
        <div><small>Шаг стоит</small><strong>${escapeHtml(String(previewCost))} фт.</strong></div>
      </div>
      ${reasons}
      <div class="master-runtime-move-maneuvers">
        <button class="btn" type="button" data-master-runtime-action="combat-move-maneuver" data-move-maneuver="dash_action" data-entry-id="${escapeHtml(entry.entry_id)}" ${canAction ? "" : "disabled"}>Рывок • действие</button>
        ${bonusMovement.dash ? `<button class="btn" type="button" title="${escapeHtml(bonusMovement.dashReason)}" data-master-runtime-action="combat-move-maneuver" data-move-maneuver="dash_bonus" data-entry-id="${escapeHtml(entry.entry_id)}" ${canBonusDash ? "" : "disabled"}>Рывок • бонус</button>` : ""}
        <button class="btn" type="button" data-master-runtime-action="combat-move-maneuver" data-move-maneuver="disengage_action" data-entry-id="${escapeHtml(entry.entry_id)}" ${canAction ? "" : "disabled"}>Отход • действие</button>
        ${bonusMovement.disengage ? `<button class="btn" type="button" title="${escapeHtml(bonusMovement.disengageReason)}" data-master-runtime-action="combat-move-maneuver" data-move-maneuver="disengage_bonus" data-entry-id="${escapeHtml(entry.entry_id)}" ${canBonusDisengage ? "" : "disabled"}>Отход • бонус</button>` : ""}
        <button class="btn" type="button" data-master-runtime-action="combat-move-maneuver" data-move-maneuver="stand_prone" data-entry-id="${escapeHtml(entry.entry_id)}" ${canStand ? "" : "disabled"}>Встать</button>
      </div>
      <div class="room-step-controls"><label class="master-runtime-move-distance">Шаг, фт.<input id="masterRuntimeMoveDistance" type="number" min="1" value="${escapeHtml(String(step))}" ${disabled}></label>
      <div class="master-runtime-move-grid">${directionButtons}</div>
      <div class="master-runtime-move-preview-status" data-master-runtime-move-preview-status hidden></div>
      <div class="master-runtime-move-height">
        <button class="btn" type="button" data-master-runtime-action="move-combat-token" data-move-dir="up" data-entry-id="${escapeHtml(entry.entry_id)}" ${disabled}>Высота +</button>
        <button class="btn" type="button" data-master-runtime-action="move-combat-token" data-move-dir="down" data-entry-id="${escapeHtml(entry.entry_id)}" ${disabled}>Высота −</button>
      </div>
      ${canManage ? `<label class="master-runtime-move-free"><input id="masterRuntimeMoveFree" type="checkbox" ${canManage ? "" : "disabled"}> Без расхода движения</label>` : ""}
      </div>
    </section>
  `;
}

function renderCombatSceneContractPanel(table, combat, canManage = false) {
  const scene = normalizeCombatScene(combat?.scene, table);
  const entries = safeArray(combat?.entries);
  const rows = entries.map((entry, index) => {
    const token = normalizeCombatSceneToken(entry, index, entry.type);
    const deadMark = isDeadEnemyCombatEntry(entry) ? " ✕" : displayText(entry.status, "") === "down" ? " ↓" : "";
    return `
      <div class="master-runtime-scene-token-row">
        <strong>${escapeHtml(entry.name || "Участник")}${deadMark}</strong>
        <label>X<input type="number" step="${escapeHtml(String(scene.grid_size_ft))}" data-master-runtime-scene-entry-field="x" data-entry-id="${escapeHtml(entry.entry_id)}" value="${escapeHtml(String(Math.round(snapSceneCoordinate(token.x, scene, "x"))))}" ${canManage ? "" : "disabled"}></label>
        <label>Y<input type="number" step="${escapeHtml(String(scene.grid_size_ft))}" data-master-runtime-scene-entry-field="y" data-entry-id="${escapeHtml(entry.entry_id)}" value="${escapeHtml(String(Math.round(snapSceneCoordinate(token.y, scene, "y"))))}" ${canManage ? "" : "disabled"}></label>
        <label>Высота<input type="number" step="${escapeHtml(String(scene.grid_size_ft))}" data-master-runtime-scene-entry-field="z" data-entry-id="${escapeHtml(entry.entry_id)}" value="${escapeHtml(String(Math.round(token.z || 0)))}" ${canManage ? "" : "disabled"}></label>
        <label>Укрытие
          <select data-master-runtime-scene-entry-field="cover" data-entry-id="${escapeHtml(entry.entry_id)}" ${canManage ? "" : "disabled"}>
            ${["none", "half", "three_quarters", "full"].map((value) => `<option value="${value}" ${token.cover === value ? "selected" : ""}>${escapeHtml(coverLabel(value))}</option>`).join("")}
          </select>
        </label>
        <label class="master-runtime-scene-visible-toggle"><input type="checkbox" data-master-runtime-scene-entry-visible="${escapeHtml(entry.entry_id)}" ${token.visible_to_players ? "checked" : ""} ${canManage ? "" : "disabled"}> игрокам</label>
        ${canManage ? `<button class="btn" type="button" data-master-runtime-action="center-combat-token" data-entry-id="${escapeHtml(entry.entry_id)}">в центр</button>` : ""}
      </div>
    `;
  }).join("");

  return `
    <section class="master-runtime-scene-contract-panel">
      <div class="master-runtime-panel-head"><span>Сцена / движение / видимость</span><small>map contract</small></div>
      <div class="master-runtime-scene-contract-grid">
        <label>Карта<input id="masterRuntimeCombatSceneMapName" value="${escapeHtml(scene.map_name)}" ${canManage ? "" : "disabled"}></label>
        <label>Ширина, фт.<input id="masterRuntimeCombatSceneWidth" type="number" min="20" value="${escapeHtml(String(scene.width))}" ${canManage ? "" : "disabled"}></label>
        <label>Высота, фт.<input id="masterRuntimeCombatSceneHeight" type="number" min="20" value="${escapeHtml(String(scene.height))}" ${canManage ? "" : "disabled"}></label>
        <label>Клетка, фт.<input id="masterRuntimeCombatSceneGrid" type="number" min="1" value="${escapeHtml(String(scene.grid_size_ft))}" ${canManage ? "" : "disabled"}></label>
        <label>Свет<input id="masterRuntimeCombatSceneLight" value="${escapeHtml(scene.light)}" ${canManage ? "" : "disabled"}></label>
        <label>Поверхность<input id="masterRuntimeCombatSceneTerrain" value="${escapeHtml(scene.terrain)}" ${canManage ? "" : "disabled"}></label>
        <label>Видимость
          <select id="masterRuntimeCombatSceneVisibility" ${canManage ? "" : "disabled"}>
            ${["party", "public", "gm"].map((value) => `<option value="${value}" ${scene.visibility_mode === value ? "selected" : ""}>${escapeHtml(sceneVisibilityLabel(value))}</option>`).join("")}
          </select>
        </label>
        ${canManage ? `<button class="btn btn-primary" type="button" data-master-runtime-action="save-combat-scene">Сохранить карту сцены</button>` : ""}
      </div>
      ${canManage ? `
        <div class="master-runtime-scene-contract-actions">
          <button class="btn" type="button" data-master-runtime-action="seed-combat-scene">Создать/расставить сцену</button>
          <button class="btn" type="button" data-master-runtime-action="start-combat">Собрать LSS в бой</button>
          <button class="btn" type="button" data-master-runtime-action="add-selected-enemy">Добавить выбранного монстра</button>
        </div>
      ` : ""}
      ${renderCombatSceneMap(combat, { compact: false, canManage })}
      <div class="master-runtime-scene-token-editor">
        ${rows || `<div class="master-runtime-empty">Сначала собери инициативу или добавь монстра.</div>`}
      </div>
    </section>
  `;
}

function coverLabel(value = "none") {
  const map = { none: "нет", half: "1/2", three_quarters: "3/4", full: "полное" };
  return map[value] || value || "нет";
}

function sceneVisibilityLabel(value = "party") {
  const map = { party: "партия", public: "публично", gm: "только GM" };
  return map[value] || value || "партия";
}

function renderCompactEventPanel(table, limit = 4) {
  const events = getVisibleMasterEvents(table, canManageTable(table)).slice(0, limit);
  return `
    <section class="master-runtime-panel master-runtime-compact-events">
      <button class="master-runtime-panel-head master-runtime-mini-journal-head" type="button" data-master-runtime-action="open-journal" title="Открыть полный журнал событий">
        <span>Журнал</span><small>${escapeHtml(String(safeArray(table?.events).length))}</small>
      </button>
      <button class="master-runtime-mini-journal-open" type="button" data-master-runtime-action="open-journal">
        Открыть полный журнал
      </button>
      <div class="master-runtime-event-list compact" data-master-runtime-action="open-journal" role="button" tabindex="0" title="Открыть журнал">
        ${events.length ? events.map(renderEventRow).join("") : `<div class="master-runtime-muted">Событий пока нет.</div>`}
      </div>
    </section>
  `;
}

function renderDiceDrawer(table) {
  const combat = normalizeCombat(table?.combat, table);
  const open = MASTER_ROOM_STATE.ui.diceDrawerOpen;
  return `
    <details data-battle-disclosure="dice" class="master-runtime-dice-drawer" ${open ? "open" : ""}>
      <summary title="Быстрый бросок без расхода действия"><span aria-hidden="true">⚄</span> Кубы <small>${combat.last_roll ? escapeHtml(`${combat.last_roll.total} ${combat.last_roll.dice || ""}`) : ""}</small></summary>
      <div class="room-dice-box"><div class="master-runtime-dice-grid">
        ${["d4", "d6", "d8", "d10", "d12", "d20", "d100"].map((die) => `
          <button class="btn" type="button" data-master-runtime-roll-die="${die}">${die.toUpperCase()}</button>
        `).join("")}
      </div>
      <div class="master-runtime-last-roll">
        ${combat.last_roll ? `<strong>${escapeHtml(String(combat.last_roll.total))}</strong><span>${escapeHtml(combat.last_roll.dice || "")}</span>` : `<span>Последний бросок появится здесь.</span>`}
      </div>
      </div>
    </details>
  `;
}

function renderShellHeader(table, canManage) {
  const combat = canManage ? normalizeCombat(table.combat, table) : null;
  const user = getCurrentUser();
  const action = (key,label) => `<button type="button" data-master-runtime-action="${key}">${label}</button>`;
  return `<header class="room-heading">
    <div class="room-title">
      <div class="room-portrait" aria-hidden="true">${renderAvatar(user?.avatar_url, canManage ? table.owner_label || "М" : user?.username || "И", "room-face")}</div>
      <div>
        <small>${canManage ? "Мастер" : "Игрок"} · ${escapeHtml(table.campaign || "Кампания")}</small>
        <h2>${escapeHtml(table.title)}</h2>
      </div>
    </div>
    ${canManage ? `<div class="room-summary">
      <span>ID ${escapeHtml(table.token)}</span><span>В сети · ${safeArray(table.members).filter(m=>m.online).length}</span>
      <span>${escapeHtml(table.scene || "Стартовая сцена")}${combat.active ? ` · Раунд ${combat.round}` : ""}</span>
    </div>` : ""}
    <div class="room-links">
      ${ownsLocalTable(table) ? action("toggle-local-view",canManage ? "Вид игрока" : "Вид мастера") : ""}
      ${action("back-to-table-list","К столам")}${action("exit-to-cabinet","В кабинет")}
    </div>
  </header>`;
}

function renderTableTabs(table = getActiveTable(), canManage = false) {
  const tabs = getVisibleMasterTabs(table, canManage);
  if (tabs.length < 2) return "";
  return `<nav class="room-sections" aria-label="Разделы стола">
    ${tabs.map(tab => `<button type="button" data-master-runtime-tab="${tab.key}"
      ${MASTER_ROOM_STATE.activeTab === tab.key ? 'aria-current="page"' : ""}>
      <span aria-hidden="true">${tab.icon}</span>${!canManage && tab.key === "table" ? "Сцена" : escapeHtml(tab.label)}
    </button>`).join("")}
  </nav>`;
}

function renderLobby() {
  return `
    <div class="master-runtime-lobby">
      <header class="master-runtime-lobby-title room-banner">
        <small>Master Room</small><h2>Игровые столы</h2>
      </header>
      <section class="master-runtime-lobby-card master-runtime-lobby-join">
        <h3>Войти в партию</h3>
        <p>Введите код приглашения от мастера.</p>
        <div class="master-runtime-lobby-join-fields">
          <input id="masterRuntimeJoinToken" aria-label="Код приглашения" value="${escapeHtml(MASTER_ROOM_STATE.joinToken || "")}" placeholder="Код приглашения">
          <button class="btn btn-primary" type="button" data-master-runtime-action="join-table">Войти</button>
        </div>
      </section>
      ${getToken() ? `<section class="master-runtime-lobby-card room-shared">
        <h3>Общий стол</h3>
        <label>Карта <select id="shared-start-map"><option value="river-fort">Переправа</option><option value="blank">Пустое поле / своя карта</option></select></label>
        <div class="master-runtime-lobby-join-fields">
          <input aria-label="Название общего стола" id="masterRuntimeSharedTitle" maxlength="120" placeholder="Название стола">
          <button class="btn btn-primary" type="button" data-master-runtime-action="create-shared-table">Создать</button>
        </div>
      </section>` : ""}
      <section class="master-runtime-lobby-card master-runtime-lobby-create">
        <h3>Подготовка сессии</h3>
        <label>Карта <select id="local-start-map"><option value="river-fort">Переправа</option><option value="blank">Пустое поле / своя карта</option></select></label>
        <div class="master-runtime-lobby-actions">
          <button class="btn btn-primary" type="button" data-master-runtime-action="quick-create-table">Быстрый стол</button>
          <button class="btn" type="button" data-master-runtime-action="toggle-create" aria-expanded="${MASTER_ROOM_STATE.ui.createOpen}"${MASTER_ROOM_STATE.ui.createOpen ? ' aria-controls="masterRuntimeCreateDrawer"' : ""}>${MASTER_ROOM_STATE.ui.createOpen ? "Свернуть" : "Настроить"}</button>
        </div>
      </section>
      ${MASTER_ROOM_STATE.ui.createOpen ? renderCreateDrawer() : ""}
      ${MASTER_ROOM_STATE.tables.length ? `
        <div class="master-runtime-lobby-tools">
          <input class="master-runtime-lobby-search" id="masterRuntimeTableSearch" aria-label="Поиск столов" placeholder="Поиск по названию, кампании или коду" value="${escapeHtml(MASTER_ROOM_STATE.searchQuery || "")}">
          <button class="btn" type="button" data-master-runtime-action="clear-table-search">Сбросить</button>
        </div>
      ` : ""}
      ${renderTableList(true)}
    </div>
  `;
}

function renderCreateDrawer() {
  return `
    <section class="master-runtime-drawer" id="masterRuntimeCreateDrawer" aria-label="Настройки нового стола">
      <div class="master-runtime-form-grid">
        <label>Название стола<input id="masterRuntimeCreateTitle" placeholder="Подземелье Арканума"></label>
        <label>Кампания<input id="masterRuntimeCreateCampaign" placeholder="Тени Лираэля"></label>
        <label>Сцена<input id="masterRuntimeCreateScene" placeholder="Зал древних стражей"></label>
        <label>Код<input id="masterRuntimeCreateToken" placeholder="автоматически"></label>
        <label class="span-2">Описание сцены<textarea id="masterRuntimeCreateDescription" rows="3" placeholder="Кратко: где партия, что видно, что скрыто..."></textarea></label>
      </div>
      <div class="master-runtime-actions-row">
        <button class="btn btn-primary" type="button" data-master-runtime-action="create-table">Создать стол</button>
        <button class="btn" type="button" data-master-runtime-action="toggle-create">Скрыть</button>
      </div>
    </section>
  `;
}

function renderTableList(compact = false) {
  const query = String(MASTER_ROOM_STATE.searchQuery || "").trim().toLowerCase();
  const allTables = MASTER_ROOM_STATE.tables;
  const tables = query
    ? allTables.filter((table) => [table.title, table.campaign, table.scene, table.token].some((value) => String(value || "").toLowerCase().includes(query)))
    : allTables;
  if (!allTables.length) return `<div class="master-runtime-empty">Здесь появятся ваши сохранённые столы.</div>`;
  if (!tables.length) return `<div class="master-runtime-empty">По этому поиску столы не найдены.</div>`;
  return `
    <section class="master-runtime-table-list ${compact ? "compact" : ""}">
      <div class="master-runtime-section-head">
        <div><span>Столы</span><strong>${escapeHtml(String(tables.length))}</strong></div>
      </div>
      <div class="master-runtime-table-list-grid">
        ${tables.map((table) => {
          const canDelete = !table.sharedCombatId && canManageTable(table);
          return `
            <article class="master-runtime-table-card-wrap ${String(table.id) === String(MASTER_ROOM_STATE.activeTableId) ? "active" : ""}">
              <button class="master-runtime-table-card ${String(table.id) === String(MASTER_ROOM_STATE.activeTableId) ? "active" : ""}" type="button" data-master-runtime-table="${escapeHtml(table.id)}">
                <span>${escapeHtml(table.title)}</span>
                <small>${escapeHtml(table.sharedCombatId ? "Общий стол" : table.scene || "Сцена")}</small>
                <em>${escapeHtml(safeArray(table.members).length)} участников</em>
              </button>
              ${canDelete ? `<button class="btn btn-danger master-runtime-table-delete" type="button" title="Удалить стол без возможности восстановления" aria-label="Удалить стол ${escapeHtml(table.title)}" data-master-runtime-delete-table="${escapeHtml(table.id)}">Удалить</button>` : ""}
            </article>
          `;
        }).join("")}
      </div>
    </section>
  `;
}

function renderCombatRailDrawer(title, subtitle, body, options = {}) {
  const open = Boolean(options.open);
  const kind = displayText(options.kind, "panel");
  return `
    <details class="master-runtime-rail-drawer master-runtime-rail-drawer-${escapeHtml(kind)}" ${open ? "open" : ""}>
      <summary>
        <span>${escapeHtml(title)}</span>
        <small>${escapeHtml(subtitle || "нажми, чтобы открыть")}</small>
        <b aria-hidden="true">⌄</b>
      </summary>
      <div class="master-runtime-rail-drawer-body">${body}</div>
    </details>
  `;
}

function renderRightRail(table, canManage) {
  // В боевом rail оставляем только контекст текущего хода. Полный журнал уже
  // расположен в центре боя и имеет отдельную вкладку, поэтому его мини-копия
  // справа удалена: она дублировала события и растягивала страницу на несколько экранов.
  const tab = MASTER_ROOM_STATE.activeTab || "table";
  if (!table || tab !== "combat") return "";

  const gmTools = canManage ? `
    <section class="master-runtime-panel master-runtime-context-panel">
      <div class="master-runtime-quick-grid master-runtime-context-grid">
        ${renderContextNavButtons("combat", canManage)}
      </div>
      ${renderActorModelHint("combat")}
    </section>
  ` : `
    <section class="master-runtime-panel master-runtime-context-panel">
      <p class="master-runtime-muted">Игрок видит открытую сцену, свой ход и публичный журнал. GM-инструменты скрыты.</p>
    </section>
  `;

  return `
    <aside class="master-runtime-rail master-runtime-rail-context master-runtime-rail-combat">
      ${renderCombatRailDrawer(canManage ? "GM-инструменты" : "Ход боя", canManage ? "служебные действия" : "player layer", gmTools, { kind: "tools", open: false })}
      ${renderCombatRailDrawer("Мини-карта и сцена", "открыть обзор", renderCombatSceneMiniPanel(table, canManage), { kind: "scene", open: false })}
      ${renderCombatRailDrawer("Выбранный токен", "цель и быстрые действия", renderCombatSelectedPanel(table, canManage), { kind: "selected", open: false })}
      ${renderCombatRailDrawer("Движение хода", "позиция и манёвры", renderCombatMovementPanel(table, canManage), { kind: "movement", open: false })}
    </aside>
  `;
}

const MASTER_JOURNAL_FILTERS = [
  { key: "all", label: "Все" },
  { key: "combat", label: "Бой" },
  { key: "move", label: "Мувы" },
  { key: "attack", label: "Атаки" },
  { key: "spell", label: "Спеллы" },
  { key: "hp", label: "HP" },
  { key: "effect", label: "Эффекты" },
  { key: "dice", label: "Кубы/проверки" },
  { key: "system", label: "Система" },
  { key: "note", label: "Заметки" },
];

function getMasterJournalCategory(event = {}) {
  const raw = displayText(event.combat_type || event.event_type || event.type, "system").toLowerCase();
  if (["move", "movement", "dash", "disengage"].includes(raw)) return "move";
  if (["attack", "weapon_attack", "melee", "ranged"].includes(raw)) return "attack";
  if (["spell", "spell_attack", "cast"].includes(raw)) return "spell";
  if (["damage", "heal", "healing", "hp"].includes(raw)) return "hp";
  if (["effect", "condition", "buff", "debuff", "trap", "zone"].includes(raw)) return "effect";
  if (["roll", "check", "save", "saving_throw", "dice"].includes(raw)) return "dice";
  if (["note", "notes"].includes(raw) || String(event.type || "").toLowerCase() === "note") return "note";
  if (["turn", "round", "combat", "spawn", "death", "down"].includes(raw)) return "combat";
  return "system";
}

function getMasterJournalCategoryLabel(category = "system") {
  return MASTER_JOURNAL_FILTERS.find((item) => item.key === category)?.label || "Система";
}

function getMasterJournalActors(events = []) {
  const values = new Set();
  safeArray(events).forEach((event) => {
    const actor = displayText(event.actor || event.actor_name, "");
    if (actor && actor !== "system") values.add(actor);
  });
  return Array.from(values).sort((a, b) => a.localeCompare(b, "ru"));
}

function masterJournalEventMatchesFilter(event = {}, filter = "all") {
  const category = getMasterJournalCategory(event);
  if (filter === "all") return true;
  if (filter === "combat") return ["combat", "move", "attack", "spell", "hp", "effect", "dice"].includes(category);
  return category === filter;
}

function getFilteredMasterEvents(table = getActiveTable(), canManage = false) {
  const events = getVisibleMasterEvents(table, canManage);
  const filter = displayText(MASTER_ROOM_STATE.ui.journalFilter, "all");
  const query = displayText(MASTER_ROOM_STATE.ui.journalQuery, "").toLowerCase();
  const actor = displayText(MASTER_ROOM_STATE.ui.journalActor, "all");
  return events.filter((event) => {
    if (!masterJournalEventMatchesFilter(event, filter)) return false;
    const eventActor = displayText(event.actor || event.actor_name, "");
    if (actor !== "all" && eventActor !== actor) return false;
    if (!query) return true;
    const haystack = [
      event.title,
      event.description,
      event.actor,
      event.target_name,
      event.combat_type,
      event.type,
      event.dice,
      event.outcome,
      event.damage_type,
    ].map((value) => displayText(value, "").toLowerCase()).join(" ");
    return haystack.includes(query);
  });
}

function renderMasterJournalRows(table, canManage = false) {
  const filtered = getFilteredMasterEvents(table, canManage);
  const limit = Math.max(12, safeNumber(MASTER_ROOM_STATE.ui.journalVisibleCount, 36));
  const visible = filtered.slice(0, limit);
  return {
    filtered,
    visible,
    html: visible.length ? visible.map(renderEventRow).join("") : `<div class="master-runtime-empty">По выбранным фильтрам событий нет.</div>`,
  };
}

function renderMasterJournalDetails(table, canManage = false) {
  const events = getFilteredMasterEvents(table, canManage);
  const event = events.find((item) => String(item.id) === String(MASTER_ROOM_STATE.ui.selectedEventId)) || events[0];
  if (!event) return `<p class="master-runtime-muted">Выбери событие в журнале.</p>`;
  const category = getMasterJournalCategory(event);
  const facts = [
    event.actor ? ["Кто", event.actor] : null,
    event.target_name ? ["Цель", event.target_name] : null,
    event.round ? ["Раунд", event.round] : null,
    event.dice ? ["Куб", event.dice] : null,
    event.total !== null && event.total !== undefined ? ["Итог", event.total] : null,
    event.damage ? ["HP", `${event.damage}${event.damage_type ? ` ${event.damage_type}` : ""}`] : null,
    event.turn_resource ? ["Ресурс", event.turn_resource] : null,
    event.outcome ? ["Результат", event.outcome] : null,
  ].filter(Boolean);
  return `
    <div class="master-runtime-journal-detail-head">
      <span>${escapeHtml(getMasterJournalCategoryLabel(category))}</span>
      <time>${escapeHtml(formatDateTime(event.created_at))}</time>
    </div>
    <h3>${escapeHtml(event.title)}</h3>
    <p>${escapeHtml(event.description || "Без подробностей")}</p>
    ${facts.length ? `<div class="master-runtime-journal-facts">${facts.map(([label, value]) => `<div><small>${escapeHtml(String(label))}</small><strong>${escapeHtml(String(value))}</strong></div>`).join("")}</div>` : ""}
    <small>${escapeHtml(event.scope || "public")}</small>
  `;
}

function bindMasterJournalEventRows(root, table, canManage) {
  root.querySelectorAll("[data-master-runtime-event]").forEach((btn) => {
    if (btn.dataset.boundMasterEvent === "1") return;
    btn.dataset.boundMasterEvent = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.selectedEventId = btn.dataset.masterRuntimeEvent || "";
      root.querySelectorAll("[data-master-runtime-event]").forEach((row) => row.classList.toggle("active", row === btn));
      const details = root.querySelector("[data-master-journal-details]");
      if (details) details.innerHTML = renderMasterJournalDetails(table, canManage);
    });
  });
}

function refreshMasterJournalDom(root, table, canManage = false) {
  if (!root || !table) return;
  const rows = renderMasterJournalRows(table, canManage);
  const list = root.querySelector("[data-master-journal-list]");
  if (list) list.innerHTML = rows.html;
  const count = root.querySelector("[data-master-journal-count]");
  if (count) count.textContent = `${rows.visible.length} из ${rows.filtered.length}`;
  const more = root.querySelector("[data-master-journal-more]");
  if (more) {
    more.hidden = rows.visible.length >= rows.filtered.length;
    more.textContent = `Показать ещё (${Math.min(36, Math.max(0, rows.filtered.length - rows.visible.length))})`;
  }
  const details = root.querySelector("[data-master-journal-details]");
  if (details) details.innerHTML = renderMasterJournalDetails(table, canManage);
  root.querySelectorAll("[data-master-journal-filter]").forEach((btn) => btn.classList.toggle("active", btn.dataset.masterJournalFilter === MASTER_ROOM_STATE.ui.journalFilter));
  bindMasterJournalEventRows(root, table, canManage);
}

function renderEventRow(event) {
  const category = getMasterJournalCategory(event);
  const actor = displayText(event.actor || event.actor_name, "system");
  const target = displayText(event.target_name, "");
  const meta = [actor !== "system" ? actor : "", target ? `→ ${target}` : "", event.round ? `Раунд ${event.round}` : ""].filter(Boolean).join(" • ");
  return `
    <button class="master-runtime-event-row master-runtime-event-${escapeHtml(category)} ${String(event.id) === String(MASTER_ROOM_STATE.ui.selectedEventId) ? "active" : ""}" type="button" data-master-runtime-event="${escapeHtml(event.id)}">
      <span class="master-runtime-event-icon">${eventIcon(event.combat_type || event.type)}</span>
      <span class="master-runtime-event-copy">
        <span class="master-runtime-event-kicker">${escapeHtml(getMasterJournalCategoryLabel(category))}${meta ? ` • ${escapeHtml(meta)}` : ""}</span>
        <strong>${escapeHtml(event.title)}</strong>
        <small>${escapeHtml(clampText(event.description || actor, 110))}</small>
      </span>
      <time>${escapeHtml(formatTime(event.created_at))}</time>
    </button>
  `;
}

function eventIcon(type) {
  const value = displayText(type, "system").toLowerCase();
  const map = {
    combat: "⚔", turn: "➜", round: "◎", spawn: "＋",
    move: "➜", movement: "➜", attack: "⚔", spell: "✦",
    roll: "◇", check: "◇", save: "🛡", damage: "🔥", heal: "✚",
    effect: "◌", buff: "↑", debuff: "↓", trap: "⚠",
    grant: "✦", table: "♛", access: "▣", note: "✎", system: "◉",
  };
  return map[value] || "•";
}

function renderCampaignOverview(table) {
  const notes=getVisibleMasterNotes(table,true);
  const events=safeArray(table.events);
  const go=(key,title)=>`<button type="button" class="btn" data-master-runtime-tab="${key}">${title}</button>`;
  return `<div class="campaign-home">
    <section class="campaign-scene">
      <small>Текущая сцена</small>
      <h2>${escapeHtml(table.scene || "Начало приключения")}</h2>
      <p>${escapeHtml(table.scene_description || "Добавьте описание сцены, чтобы задать начало приключения.")}</p>
      <div class="campaign-actions">
        <button type="button" class="btn btn-primary" data-master-runtime-action="open-game-board">Редактор карты</button>
        ${go("combat",table.combat?.active ? "К бою" : "Подготовить бой")}
      </div>
      <details><summary>Изменить сцену и стол</summary>
        <label>Название стола<input id="masterRuntimeSceneTitle" value="${escapeHtml(table.title)}"></label>
        <label>Сцена<input id="masterRuntimeSceneName" value="${escapeHtml(table.scene)}"></label>
        <label>Описание<textarea id="masterRuntimeSceneDescription" rows="4">${escapeHtml(table.scene_description)}</textarea></label>
        <div class="campaign-actions"><button type="button" class="btn btn-primary" data-master-runtime-action="save-scene">Сохранить сцену</button>
        <button type="button" class="btn btn-danger" data-master-runtime-delete-table="${escapeHtml(table.id)}">Удалить стол</button></div>
      </details>
    </section>
    ${renderCampaignParty(table,true)}
    <section class="campaign-tools"><h3>Быстрые действия</h3>
      <div class="campaign-actions"><button type="button" class="btn" data-master-runtime-action="open-map">Карта мира</button>${go("grants","Выдать награду")}${go("traders","Торговцы · "+safeArray(table.traders).length)}
      <button type="button" class="btn" data-master-runtime-action="open-inventory">Инвентарь</button>
      <button type="button" class="btn" data-master-runtime-action="open-lss">Лист персонажа</button></div>
      <details><summary>Что открыто игрокам</summary>
      ${["scene","map","journal"].map((k,i)=>`<p>${["Сцена","Карта","Журнал"][i]} · ${escapeHtml(accessLabel(table.access[k]))}</p>`).join("")}${go("access","Изменить доступ")}</details>
    </section>
    <section><header><h3>Заметки</h3>${go("notes","Открыть")}</header>
      ${notes.slice(0,3).map(n=>`<p><strong>${escapeHtml(n.title)}</strong><br>${escapeHtml(clampText(n.text,115))}</p>`).join("")||"<p>Здесь появятся последние заметки к сессии.</p>"}
    </section>
    <section><header><h3>Журнал</h3>${go("journal","Все события")}</header>
      ${events.slice(0,3).map(e=>`<p>${escapeHtml(e.title)}${e.description?" · "+escapeHtml(clampText(e.description,90)):""}</p>`).join("")||"<p>Событий пока нет.</p>"}
    </section>
    <details class="campaign-tables"><summary>Другие столы</summary>${renderTableList()}</details>
  </div>`;
}

function renderCampaignParty(table, manage = false) {
  const members = safeArray(table.members);
  const tag = manage ? "button" : "div";
  return `<section class="campaign-party"><header><h3>Партия · ${members.length}</h3>
    ${manage ? '<button class="btn" type="button" data-master-runtime-tab="party">Управление</button>' : ""}</header>
    ${members.map(m => {
      const name = m.selected_character_name || m.nickname || "Участник";
      const details = manage ? [m.class_name, m.level && m.level+" ур."].filter(Boolean) : [];
      details.push(m.online ? "В сети" : "Не в сети");
      return `<${tag} class="campaign-member" ${manage ? `type="button" data-master-runtime-select-member="${escapeHtml(m.id)}"` : ""}>
        ${renderAvatar(m.portrait_url,name,"master-runtime-mini-avatar")}
        <span class="campaign-member-name"><strong>${escapeHtml(name)}</strong>
        <small>${escapeHtml(details.join(" · "))}</small></span>${manage ? "›" : ""}
      </${tag}>`;
    }).join("") || "<p>За столом пока нет участников.</p>"}
  </section>`;
}

function renderTableOverview(table, canManage) {
  if (canManage) return renderCampaignOverview(table);
  const scene = isVisibleAccessValue(table.access.scene);
  const map = isVisibleAccessValue(table.access.map) && canSeeMasterTab("combat",table,false);
  return `<div class="campaign-home player-home">
    <section class="campaign-scene">
      <small>${scene ? "Текущая сцена" : "За столом"}</small>
      <h2>${escapeHtml(scene ? table.scene : table.title)}</h2>
      ${scene && table.scene_description ? `<p>${escapeHtml(table.scene_description)}</p>` : ""}
      <div class="campaign-actions">
        ${map ? '<button type="button" class="btn btn-primary" data-master-runtime-action="open-game-board">На карту</button>' : ""}
        <button type="button" class="btn" data-master-runtime-action="open-lss">Мой персонаж</button>
        <button type="button" class="btn" data-master-runtime-action="open-inventory">Инвентарь</button>
      </div>
    </section>
    ${renderCampaignParty(table)}
  </div>`;
}

function accessLabel(value) {
  const map = { public: "открыто", party: "по сцене", hidden: "скрыто", gm: "только GM" };
  return map[value] || value || "—";
}

function renderPartyStage(table, canManage) {
  if (!canManage) return renderTableOverview(table, false);
  const members = safeArray(table.members);
  const selected = members.find(m => String(m.id) === String(MASTER_ROOM_STATE.ui.selectedMemberId)) || members[0];
  return `
    <div class="master-runtime-stage master-runtime-stage-party">
      <section class="master-runtime-panel master-runtime-party-grid-panel">
        <div class="master-runtime-panel-head"><span>Партия · ${members.length}</span></div>
        <div class="room-party-actions">
          <button class="btn btn-primary" type="button" data-master-runtime-action="add-current-user">Добавить себя</button>
          <button class="btn" type="button" data-master-runtime-action="add-manual-member">Добавить вручную</button>
        </div>
        <div class="master-runtime-party-grid">
          ${members.map(member => renderMemberCard(member, member === selected)).join("") || '<p>Добавьте первого участника, чтобы выбрать его лист.</p>'}
        </div>
        ${members.length ? renderMasterPartyProfileAudit(table) : ""}
        <div class="room-party-actions">
          <button class="btn" type="button" data-master-runtime-action="open-lss">Мой персонаж</button>
          <button class="btn" type="button" data-master-runtime-action="open-inventory">Мой инвентарь</button>
        </div>
      </section>
      ${selected ? renderSelectedMemberPanel(table, canManage, selected) : ""}
    </div>`;
}

function renderMemberCard(member, active) {
  const name = member.selected_character_name || member.nickname;
  const readiness = member.lss_readiness || {};
  const issue = readiness.status === "blocked" || readiness.status === "review";
  const hp = [member.hp_current,member.hp_max].map(n => escapeHtml(String(n ?? "—"))).join(" / ");
  return `<button class="room-hero" type="button" aria-pressed="${active}" data-master-runtime-select-member="${escapeHtml(member.id)}">
    ${renderAvatar(member.portrait_url,name,"room-hero-face")}
    <span class="room-hero-info">
      <strong>${escapeHtml(name)}</strong>
      <span>${escapeHtml([member.class_name,member.level && member.level+" ур.",member.online ? "В сети" : "Не в сети"].filter(Boolean).join(" · "))}</span>
      <span class="room-hp"><meter min="0" max="100" value="${hpPercent(member)}" aria-label="Здоровье"></meter>ОЗ ${hp}</span>
      ${issue ? `<small>${escapeHtml(getMasterLssReadinessLabel(readiness))}</small>` : ""}
    </span>
  </button>`;
}

function renderSelectedMemberPanel(table, canManage, selected) {
  return `
    <section class="master-runtime-panel master-runtime-selected-member">
      <div class="master-runtime-panel-head"><span>Лист участника</span><button class="btn room-back-party" type="button" data-party-return>К списку</button></div>
      <div class="master-runtime-selected-layout">
        <div class="master-runtime-selected-portrait">${renderAvatar(selected.portrait_url, selected.selected_character_name || selected.nickname, "master-runtime-selected-portrait")}</div>
        <div>
          <h3>${escapeHtml(selected.selected_character_name || selected.nickname)}</h3>
          <p>${escapeHtml([selected.race,selected.class_name,selected.subclass,selected.level && selected.level+" ур."].filter(Boolean).join(" · "))}</p>
          ${safeArray(selected.class_progression).length > 1 ? `<small>${escapeHtml(safeArray(selected.class_progression).map((row) => `${displayText(row.class_name, row.class_id)} ${safeNumber(row.level, 1)}${row.subclass_name ? ` • ${row.subclass_name}` : ""}`).join(" / "))}</small>` : ""}
          <div class="master-runtime-stat-line"><span>КД ${escapeHtml(String(selected.ac))}</span><span>Иниц. ${escapeHtml(String(selected.initiative))}</span><span>ОЗ ${escapeHtml(String(selected.hp_current))}/${escapeHtml(String(selected.hp_max))}</span></div>
          <div class="room-traits">
            ${selected.lss_readiness?.status && selected.lss_readiness.status !== "legacy" ? `<span>${escapeHtml(getMasterLssReadinessLabel(selected.lss_readiness))}</span>` : ""}
            <span>${escapeHtml(selected.profile_binding_id ? "Лист закреплён" : "Лист не закреплён")}</span>
            <span>Атак за действие · ${escapeHtml(String(Math.max(1, safeNumber(selected.attacks_per_action, 1))))}</span>
            ${safeArray(selected.class_resources).slice(0, 4).map((resource) => `<span>${escapeHtml(`${displayText(resource.label || resource.key, "Ресурс")}: ${getMasterClassResourceDisplay(resource)}`)}</span>`).join("")}
          </div>
        </div>
      </div>
      <div class="master-runtime-actions-row master-runtime-context-actions-row">
        <button class="btn btn-primary" type="button" data-master-runtime-tab-shortcut="combat">К бою</button>
        <button class="btn" type="button" data-master-runtime-action="sync-member-lss" data-member-id="${escapeHtml(selected.id)}">Привязать мой лист</button>
      </div>
      ${safeArray(selected.lss_readiness?.rows).length ? `
        <details class="master-runtime-drawer" ${selected.lss_readiness?.status === "blocked" ? "open" : ""}>
          <summary>Проверка листа • ${escapeHtml(getMasterLssReadinessLabel(selected.lss_readiness || {}))}</summary>
          <div class="master-runtime-selected-combat-breakdown">
            ${safeArray(selected.lss_readiness.rows).map((row) => `<p><span>${escapeHtml(`${row.status === "ok" ? "✓" : row.status === "error" ? "×" : row.status === "warning" ? "!" : "•"} ${displayText(row.title, row.key)}`)}</span><strong>${escapeHtml(row.blocking ? "блокирует" : row.repairable ? "можно исправить" : "")}</strong></p>${row.detail ? `<small>${escapeHtml(displayText(row.detail, ""))}</small>` : ""}`).join("")}
          </div>
        </details>
      ` : ""}
      <details class="master-runtime-drawer"><summary>Видимость для игроков</summary>${renderVisibilityEditor(selected, canManage)}</details>
      ${canManage ? `<button class="btn btn-danger" type="button" data-master-runtime-remove-member="${escapeHtml(selected.id)}">Убрать из партии</button>` : ""}
    </section>
  `;
}

function renderVisibilityEditor(member, canManage) {
  const fields = [
    ["sheet", "Лист"], ["inventory", "Инвентарь"], ["stats", "Статы"], ["biography", "Биография"], ["notes", "Заметки"], ["combat", "Бой"],
  ];
  return `
    <div class="master-runtime-access-grid">
      ${fields.map(([key, label]) => `
        <label>${escapeHtml(label)}
          <select data-master-runtime-member-visibility="${escapeHtml(member.id)}" data-visibility-key="${escapeHtml(key)}" ${canManage ? "" : "disabled"}>
            ${["party", "hidden", "public", "gm"].map((value) => `<option value="${value}" ${member.visibility?.[key] === value ? "selected" : ""}>${escapeHtml(accessLabel(value))}</option>`).join("")}
          </select>
        </label>
      `).join("")}
    </div>
  `;
}

function renderAccessStage(table, canManage) {
  const fields = [
    ["scene", "Описание сцены"], ["map", "Карты и маркеры"], ["quests", "Задания"], ["notes", "Заметки"], ["inventory", "Инвентарь"], ["combat", "Бой"], ["journal", "Журнал"], ["traders", "Торговцы"], ["bestiary", "Бестиарий"],
  ];
  return `
    <div class="master-runtime-stage master-runtime-stage-access">
      <section class="master-runtime-panel">
        <div class="master-runtime-panel-head"><span>Что видят игроки</span><small>${canManage ? "редактирование" : "просмотр"}</small></div>
        <div class="master-runtime-access-grid large">
          ${fields.map(([key, label]) => `
            <label>${escapeHtml(label)}
              <select data-master-runtime-access="${escapeHtml(key)}" ${canManage ? "" : "disabled"}>
                ${["party", "hidden", "public", "gm"].map((value) => `<option value="${value}" ${table.access?.[key] === value ? "selected" : ""}>${escapeHtml(accessLabel(value))}</option>`).join("")}
              </select>
            </label>
          `).join("")}
        </div>
      </section>
      <aside class="master-runtime-panel">
        <div class="master-runtime-panel-head"><span>Доступ к столу</span></div>
        <p>Мастер видит всё. Игроки видят только то, что открыто настройками стола и личной видимостью персонажа.</p>
        ${canManage ? `<button class="btn btn-primary" type="button" data-master-runtime-action="save-access">Сохранить доступы</button>` : ""}
      </aside>
    </div>
  `;
}

function renderTradersStage(table, canManage) {
  const listed = safeArray(table.traders).filter(t => canManage || t.status === "open");
  const knownTraders = getKnownTraders();
  const linkedIds = new Set(safeArray(table.traders).map((trader) => String(trader.source_id || trader.id)));
  const available = knownTraders.filter((trader) => !linkedIds.has(String(trader.source_id || trader.id)));
  return `
    <div class="master-runtime-stage master-runtime-stage-traders master-runtime-stage-traders-round32">
      <section class="master-runtime-panel master-runtime-data-panel">
        <div class="master-runtime-panel-head"><span>Торговцы за столом</span><small>${escapeHtml(String(listed.length))}</small></div>
        ${canManage ? `
          <div class="master-runtime-inline-add master-runtime-trader-add">
            <label>Из известных торговцев
              <select id="masterRuntimeTraderSelect">
                ${renderOptions(available, "", available.length ? "Выбрать торговца" : "Нет доступных торговцев")}
              </select>
            </label>
            <label>Новый торговец
              <input id="masterRuntimeTraderCustom" placeholder="Имя торговца, если его ещё нет в базе">
            </label>
            <button class="btn btn-primary" type="button" data-master-runtime-action="add-trader">Добавить к столу</button>
          </div>
        ` : ""}
        <div class="master-runtime-list master-runtime-trader-list">
          ${listed.length ? listed.map((trader) => `
            <article class="master-runtime-list-row master-runtime-trader-row">
              <span>${renderAvatar(trader.portrait_url, trader.name, "master-runtime-row-avatar")}</span>
              <div><strong>${escapeHtml(displayName(trader.name))}</strong><small>${escapeHtml(displayText(trader.type, "Торговец"))} • ${escapeHtml(displayText(trader.scene || table.scene, "сцена не назначена"))}</small></div>
              <em>${escapeHtml(trader.status === "open" ? "Открыт" : "Скрыт")}</em>
              ${canManage ? `<button class="btn" type="button" data-master-runtime-remove-trader="${escapeHtml(trader.id)}">Убрать</button>` : ""}
            </article>
          `).join("") : `<div class="master-runtime-empty">${canManage ? "Выберите торговца из списка или введите имя нового." : "Сейчас нет доступных торговцев."}</div>`}
        </div>
      </section>
      <aside class="master-runtime-panel master-runtime-helper-panel">
        <div class="master-runtime-panel-head"><span>Быстрые действия</span></div>
        <div class="campaign-actions">
          <button class="btn" type="button" data-master-runtime-action="open-inventory">Инвентарь</button>
          ${canManage || isVisibleAccessValue(table.access?.map) ? '<button class="btn" type="button" data-master-runtime-action="open-map">Карта мира</button>' : ""}
          ${canSeeMasterTab("journal",table,canManage) ? '<button class="btn" type="button" data-master-runtime-tab-shortcut="journal">Журнал событий</button>' : ""}
        </div>
      </aside>
    </div>
  `;
}

// Экран наград локального контура: карточка и журнал сами по себе не подтверждают передачу предмета на сервере.
function renderGrantsStage(table, canManage) {
  const inventoryItems = getKnownInventoryItems();
  return `
    <div class="master-runtime-stage master-runtime-stage-grants master-runtime-stage-grants-round32">
      <section class="master-runtime-panel master-runtime-grant-panel">
        <div class="master-runtime-panel-head"><span>Выдача предметов</span><small>${canManage ? "GM" : "только просмотр"}</small></div>
        <div class="master-runtime-actions-row master-runtime-context-actions-row">
          <button class="btn" type="button" data-master-runtime-action="open-inventory">Открыть инвентарь</button>
          <button class="btn" type="button" data-master-runtime-action="open-map">Карта мира</button>
        </div>
        ${canManage ? `
          <div class="master-runtime-form-grid master-runtime-grant-grid">
            <label>Игрок<select id="masterRuntimeGrantTarget">${safeArray(table.members).map((member) => `<option value="${escapeHtml(member.id)}">${escapeHtml(displayName(member.selected_character_name || member.nickname))}</option>`).join("")}</select></label>
            <label>Предмет из инвентаря
              <select id="masterRuntimeGrantKnownItem">
                ${renderOptions(inventoryItems, "", inventoryItems.length ? "Выбрать известный предмет" : "Инвентарь пуст")}
              </select>
            </label>
            <label>Свой предмет<input id="masterRuntimeGrantItem" placeholder="Например: Ключ от подземелья"></label>
            <label>Кол-во<input id="masterRuntimeGrantQty" type="number" min="1" value="1"></label>
            <label>Золото<input id="masterRuntimeGrantGold" type="number" min="0" value="0"></label>
            <label class="span-2">Причина<input id="masterRuntimeGrantReason" placeholder="Например, награда за задание"></label>
          </div>
          <div class="master-runtime-actions-row">
            <button class="btn" type="button" data-master-runtime-action="create-custom-grant-item">＋ Создать свой предмет</button>
            <button class="btn btn-primary" type="button" data-master-runtime-action="grant-reward">Выдать</button>
          </div>
        ` : `<p>Выдачи управляются мастером.</p>`}
      </section>
      <section class="master-runtime-panel master-runtime-grant-log-panel">
        <div class="master-runtime-panel-head"><span>Последние выдачи</span><small>${escapeHtml(String(safeArray(table.grants).length))}</small></div>
        <div class="master-runtime-list">${safeArray(table.grants).length ? safeArray(table.grants).slice(0, 10).map((grant) => `<div class="master-runtime-list-row"><span>✦</span><div><strong>${escapeHtml(displayText(grant.item_name || `${grant.gold} золота`, "Награда"))}</strong><small>${escapeHtml(displayText(grant.target_name, "участник"))} • ${escapeHtml(displayText(grant.reason, "без причины"))}</small></div><time>${escapeHtml(formatTime(grant.created_at))}</time></div>`).join("") : `<div class="master-runtime-empty">Выдач пока нет.</div>`}</div>
      </section>
    </div>
  `;
}


function sceneBounds(scene,start,end) {
  const size = getSceneGridSize(scene);
  const width = Math.max(size, Math.abs(end.x-start.x));
  const height = Math.max(size, Math.abs(end.y-start.y));
  return {x:Math.min(start.x,end.x,scene.width-width),y:Math.min(start.y,end.y,scene.height-height),width,height};
}

function scenePreview(scene,{tool,start,current}) {
  const x = n => n * 100 / scene.width;
  const y = n => n * 100 / scene.height;
  const box = sceneBounds(scene,start,current);
  const shape = tool === "wall"
    ? `<line class="master-runtime-board-draft-line" x1="${x(start.x)}" y1="${y(start.y)}" x2="${x(current.x)}" y2="${y(current.y)}"/>`
    : `<rect class="master-runtime-board-draft-rect ${tool==="darkness"?"is-darkness":""}" x="${x(box.x)}" y="${y(box.y)}" width="${x(box.width)}" height="${y(box.height)}"/>`;
  return shape + `<circle cx="${x(start.x)}" cy="${y(start.y)}" r=".55"/>`;
}

function sceneMeasure(scene,draft) {
  const {start,current,tool} = draft;
  const length = Math.hypot(current.x-start.x,current.y-start.y);
  if (tool==="wall") return length ? `Длина · ${+length.toFixed(1)} фт.` : "Укажите конец стены";
  const {width,height} = sceneBounds(scene,start,current);
  return `${width} × ${height} фт. · укажите второй угол`;
}

function getGameBoardToolMeta(tool = "select") {
  return ({
    select: { label: "Токены", hint: "Нажмите на объект для настройки или выберите жетон и свободную клетку для перемещения." },
    wall: { label: "Стена", hint: "Отметьте начало и конец. Стена перекроет путь и обзор." },
    obstacle: { label: "Укрытие", hint: "Отметьте два противоположных угла. Укрытие блокирует проход, но оставляет обзор." },
    light: { label: "Свет", hint: "Клик создаёт источник: яркий свет 20 фт., тусклый до 40 фт." },
    darkness: { label: "Тьма", hint: "Два клика создают область магической тьмы." },
    erase: { label: "Удаление", hint: "Кликни стену, препятствие, свет или тьму, чтобы удалить объект." },
  })[tool] || { label: "Токены", hint: "Выбери токен и клетку." };
}

function renderGameBoardEditorToolbar(table, combat, canManage = false) {
  if (!canManage) return "";
  const scene = normalizeCombatScene(combat.scene, table);
  const tool = MASTER_ROOM_STATE.ui.gameBoardTool || "select";
  const meta = getGameBoardToolMeta(tool);
  const draft = MASTER_ROOM_STATE.ui.gameBoardDraft;
  const buttons = [
    ["select", "⌖ Выбор"],
    ["wall", "╱ Стена"],
    ["obstacle", "▰ Укрытие"],
    ["light", "☀ Свет"],
    ["darkness", "◉ Тьма"],
    ["erase", "⌫ Удалить"],
  ].map(([key, label]) => `<button class="btn ${tool === key ? "btn-primary is-active" : ""}" type="button" data-master-runtime-action="set-game-board-tool" data-board-tool="${key}" aria-pressed="${tool===key}"><span aria-hidden="true">${label[0]}</span> ${label.slice(2)}</button>`).join("");
  return `
    <section class="master-runtime-board-editor-toolbar">
      <div class="master-runtime-board-editor-tools">${buttons}</div>
      <div class="master-runtime-board-editor-status">
        <strong>${escapeHtml(meta.label)}</strong>
        <span data-scene-measure>${escapeHtml(draft?.start ? sceneMeasure(scene,draft) : meta.hint)}</span>
        <small>Стены ${scene.walls.length} • укрытия ${scene.obstacles.length} • свет ${scene.light_sources.length} • зоны ${scene.zones.length}</small>
      </div>
      <div class="master-runtime-board-editor-actions">
        <button class="btn" type="button" data-master-runtime-action="clear-game-board-draft" ${MASTER_ROOM_STATE.ui.gameBoardDraft ? "" : "disabled"}>Отменить точку</button>
        <button class="btn btn-danger" type="button" data-master-runtime-action="clear-scene-geometry" ${(scene.walls.length || scene.obstacles.length || scene.light_sources.length || scene.zones.length) ? "" : "disabled"}>Очистить объекты</button>
      </div>
    </section>`;
}

function renderGameBoardSceneObjectsPanel(table, combat, canManage = false) {
  if (!canManage) return "";
  const scene = normalizeCombatScene(combat.scene, table);
  const editing=MASTER_ROOM_STATE.ui.editingScene===table.id && MASTER_ROOM_STATE.ui.gameBoardOpen;
  const rows = [
    ...scene.walls.map((item) => ({ type: "wall", id: item.id, label: item.label, meta: `X${Math.round(item.x1)} Y${Math.round(item.y1)} → X${Math.round(item.x2)} Y${Math.round(item.y2)}` })),
    ...scene.obstacles.map((item) => ({ type: "obstacle", id: item.id, label: item.label, meta: `${Math.round(item.width)}×${Math.round(item.height)} фт. • ${coverLabel(item.cover)}` })),
    ...scene.light_sources.map((item) => ({ type: "light", id: item.id, label: item.label, meta: item.active===false?"Выключен":`${Math.round(item.bright_radius_ft)}/${Math.round(item.dim_radius_ft)} фт.` })),
    ...scene.zones.filter((item) => /darkness|тьм/i.test(displayText(item.type, ""))).map((item) => ({ type: "zone", id: item.id, label: item.label, meta: `${Math.round(item.width)}×${Math.round(item.height)} фт.` })),
  ];
  return `
    <section class="master-runtime-panel master-runtime-scene-objects-panel">
      <div class="master-runtime-panel-head"><span>Объекты сцены</span><small>${rows.length}</small></div>
      <div class="master-runtime-scene-object-list">
        ${rows.length ? rows.map((row) => `
          <div class="master-runtime-scene-object-row">
            <div><strong>${escapeHtml(row.label)}</strong><small>${escapeHtml(row.meta)}</small></div>
            <button class="btn" type="button" data-master-runtime-action="${editing?"edit-scene-object":"remove-scene-object"}" data-scene-object-type="${escapeHtml(row.type)}" data-scene-object-id="${escapeHtml(row.id)}">${editing?"Свойства":"Удалить"}</button>
          </div>`).join("") : `<p class="master-runtime-muted">Объектов пока нет. Выберите инструмент и отметьте место на карте.</p>`}
      </div>
    </section>`;
}

function getGameBoardPoint(map, event, scene = {}) {
  const rect = map.getBoundingClientRect();
  const rawX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * safeNumber(scene.width, 120);
  const rawY = ((event.clientY - rect.top) / Math.max(1, rect.height)) * safeNumber(scene.height, 80);
  return snapScenePosition({ x: rawX, y: rawY, z: 0 }, scene);
}

const sceneCollections={wall:"walls",obstacle:"obstacles",light:"light_sources",zone:"zones"};

function editSceneObject(table,type,id){
  const scene=normalizeCombatScene(table.combat.scene,table);
  const collection=sceneCollections[type];
  const item=scene[collection]?.find(row=>row.id===id);
  const host=getSection("cabinet-masterroom")?.querySelector(".scene-workshop");
  if(!host || !item || !canManageTable(table))return;
  const dialog=document.createElement("dialog");
  dialog.className="scene-properties";
  dialog.setAttribute("aria-labelledby","scenePropertyTitle");
  const check=(field,label)=>`<label class="scene-check"><input type="checkbox" name="${field}" ${item[field]?"checked":""}> ${label}</label>`;
  const number=(field,label)=>`<label>${label}<input type="number" step="any" min="0" required name="${field}" value="${item[field]}"></label>`;
  const ownsSight=type==="wall"||type==="obstacle";
  dialog.innerHTML=`<form>
    <header><h3 id="scenePropertyTitle">${({wall:"Стена",obstacle:"Укрытие",light:"Источник света",zone:"Зона тьмы"})[type]}</h3>
      <button type="button" class="btn" aria-label="Закрыть без сохранения" data-cancel>✕</button></header>
    <label>Название<input name="label" required maxlength="100" value="${escapeHtml(item.label)}"></label>
    ${ownsSight?number(type==="wall"?"height":"object_height","Высота, фт.")+check("blocks_vision","Перекрывает обзор"):""}
    ${type==="obstacle"?`<label>Укрытие<select name="cover">${["none","half","three_quarters","full"].map(k=>`<option value="${k}" ${item.cover===k?"selected":""}>${coverLabel(k)}</option>`).join("")}</select></label>`:""}
    ${type==="light"?`<div class="scene-radii">${number("bright_radius_ft","Яркий свет, фт.")}${number("dim_radius_ft","Тусклый свет, фт.")}</div>
      <p>Оба радиуса отсчитываются от источника. Тусклый свет начинается за границей яркого.</p>${check("active","Источник включён")}`:""}
    <div role="alert"></div>
    <footer><button type="button" class="btn btn-danger" data-delete>Удалить</button>
    <button class="btn is-active" type="submit">Сохранить</button></footer>
  </form>`;
  host.append(dialog);
  const form=dialog.querySelector("form");
  const alert=form.querySelector("[role=alert]");
  dialog.onclose=()=>dialog.remove();
  dialog.querySelector("[data-cancel]").onclick=()=>dialog.close();
  function commit(remove){
    if(getActiveTable()!==table || !canManageTable(table))return;
    if(remove)removeSceneObjectById(scene,type,id);
    const old=table.combat.scene,previous=table.scene_state;
    table.combat.scene=table.scene_state=scene;
    if(!saveLocal()){
      table.combat.scene=old;
      table.scene_state=previous;
      alert.textContent="Не удалось записать изменения. Проверьте свободное место в браузере.";
      return;
    }
    dialog.close();
    renderMasterRoom();
  }
  dialog.querySelector("[data-delete]").onclick=()=>{
    if(confirmMasterAction("Удалить «"+item.label+"» с карты?"))commit(true);
  };
  form.onsubmit=e=>{
    e.preventDefault();
    const fields=form.elements;
    const label=fields.namedItem("label").value.trim();
    if(!label){alert.textContent="Укажите название.";return;}
    if(type==="light" && fields.dim_radius_ft.valueAsNumber<fields.bright_radius_ft.valueAsNumber){
      alert.textContent="Внешний радиус не может быть меньше радиуса яркого света.";
      fields.dim_radius_ft.focus();return;
    }
    for(const input of form.querySelectorAll("[name]")){
      item[input.name]=input.type==="checkbox"?input.checked:input.type==="number"?input.valueAsNumber:input.value.trim();
    }
    commit(false);
  };
  dialog.showModal();
}

function removeSceneObjectById(scene = {}, type = "", id = "") {
  const key = sceneCollections[type];
  scene[key] = safeArray(scene[key]).filter((item) => String(item.id || "") !== String(id || ""));
  return scene;
}

async function applyGameBoardPoint(table, point, target = null) {
  if (!table) return;
  table.combat = normalizeCombat(table.combat, table);
  const scene = normalizeCombatScene(table.combat.scene, table);
  const tool = MASTER_ROOM_STATE.ui.gameBoardTool || "select";

  if (tool === "erase") {
    const object = target?.closest?.("[data-scene-object-id]");
    if (!object) return showToast("Кликни прямо по объекту сцены");
    removeSceneObjectById(scene, object.dataset.sceneObjectType || "", object.dataset.sceneObjectId || "");
    MASTER_ROOM_STATE.ui.gameBoardDraft = null;
  } else if (tool === "light") {
    scene.light_sources.push({
      id: makeId("light"), label: `Свет ${scene.light_sources.length + 1}`,
      x: point.x, y: point.y, z: 0, bright_radius_ft: 20, dim_radius_ft: 40,
      color: "#f3c86b", active: true, magical: false,
    });
  } else if (tool === "select") {
    if (target?.closest?.("[data-master-runtime-map-token-entry]")) return;
    const entryId = MASTER_ROOM_STATE.ui.selectedCombatEntryId || getCurrentCombatEntry(table.combat)?.entry_id || "";
    const entry = safeArray(table.combat.entries).find((item) => String(item.entry_id || "") === String(entryId));
    if (!entry) return showToast("Сначала выбери токен");
    const candidate = { ...normalizeCombatSceneToken(entry, 0, entry.type), x: point.x, y: point.y };
    const collision = findCombatSceneCollision(table.combat.entries, entry, candidate, scene);
    if (collision) return showToast(`Клетка занята: ${collision.name || "другой участник"}`);
    entry.scene_state = snapScenePosition(candidate, scene);
    MASTER_ROOM_STATE.ui.selectedCombatEntryId = entry.entry_id;
  } else if (["wall", "obstacle", "darkness"].includes(tool)) {
    const draft = MASTER_ROOM_STATE.ui.gameBoardDraft;
    if (!draft || draft.tool !== tool || !draft.start) {
      MASTER_ROOM_STATE.ui.gameBoardDraft = { tool, start: point, current: point };
      renderMasterRoom();
      return;
    }
    const {x,y,width,height} = sceneBounds(scene,draft.start,point);
    if (tool === "wall") {
      if (draft.start.x === point.x && draft.start.y === point.y) return showToast("Укажите другой конец стены");
      scene.walls.push({ id: makeId("wall"), label: `Стена ${scene.walls.length + 1}`, x1: draft.start.x, y1: draft.start.y, x2: point.x, y2: point.y, height: 10, blocks_vision: true, blocks_movement: true });
    } else if (tool === "obstacle") {
      scene.obstacles.push({ id: makeId("obstacle"), label: `Укрытие ${scene.obstacles.length + 1}`, x, y, width, height, elevation: 0, object_height: 5, cover: "half", blocks_vision: false, blocks_movement: true });
    } else {
      scene.zones.push({ id: makeId("darkness"), label: `Магическая тьма ${scene.zones.length + 1}`, type: "magical_darkness", shape: "rect", x, y, width, height, magical: true, blocks_vision: true });
    }
    MASTER_ROOM_STATE.ui.gameBoardDraft = null;
  }

  table.combat.scene = normalizeCombatScene(scene, table);
  table.scene_state = table.combat.scene;
  emitMasterEvent({ type: "combat", title: "Игровое поле обновлено", description: `${getGameBoardToolMeta(tool).label}: X${Math.round(point.x)} Y${Math.round(point.y)}`, combat_type: "scene" });
  await persistMasterRoom();
  renderMasterRoom();
}

function bindGameBoardEditor(root) {
  const map = root?.querySelector?.('[data-master-runtime-board-map="1"]');
  if (!map || map.dataset.boundBoardEditor === "1") return;
  map.dataset.boundBoardEditor = "1";
  map.addEventListener("pointermove", (event) => {
    const draft = MASTER_ROOM_STATE.ui.gameBoardDraft;
    if (!draft?.start || map.closest(".panning")) return;
    const table = getActiveTable();
    if (!table) return;
    const scene = normalizeCombatScene(table.combat?.scene, table);
    const next = getGameBoardPoint(map,event,scene);
    if (next.x === draft.current.x && next.y === draft.current.y) return;
    draft.current = next;
    const preview = map.querySelector(".scene-preview");
    if (preview) preview.innerHTML = scenePreview(scene,draft);
    const measure = root.querySelector("[data-scene-measure]");
    if (measure) measure.textContent = sceneMeasure(scene,draft);
  });
  map.addEventListener("click", async (event) => {
    const table = getActiveTable();
    if (!table || !canManageTable(table)) return;
    const scene = normalizeCombatScene(table.combat?.scene, table);
    if (isActiveBattleView(table, true) && MASTER_ROOM_STATE.ui.editingScene!==table.id && MASTER_ROOM_STATE.ui.gameBoardTool === "select") return;
    const object=event.target.closest("[data-scene-object-id]");
    if(object && map.closest(".scene-workshop") && MASTER_ROOM_STATE.ui.gameBoardTool==="select"){
      editSceneObject(table,object.dataset.sceneObjectType,object.dataset.sceneObjectId);
      return;
    }
    const point = getGameBoardPoint(map, event, scene);
    await applyGameBoardPoint(table, point, event.target);
  });
}

function getPlayerVisibleEntries(combat, vision) {
  return safeArray(combat.entries).filter((entry, index) => {
    if (entry === vision.observer) return true;
    const token = normalizeCombatSceneToken(entry, index, entry.type);
    return !token.hidden && token.visible_to_players && Boolean(vision.resultById.get(String(entry.entry_id))?.visible);
  });
}

function renderGameBoardInitiative(combat, canManage, vision) {
  const current = getCurrentCombatEntry(combat);
  const visibleEntries = canManage ? safeArray(combat.entries) : getPlayerVisibleEntries(combat, vision);
  return `
    <div class="master-runtime-game-board-initiative" aria-label="Инициатива">
      ${visibleEntries.map((entry) => {
        const hostile = normalizeCombatDisposition(entry) === "hostile";
        const active = String(entry.entry_id || "") === String(current?.entry_id || "");
        const dead = isDeadEnemyCombatEntry(entry);
        return `
          <button class="master-runtime-game-board-init-card ${hostile ? "is-hostile" : "is-ally"} ${active ? "is-active" : ""} ${dead ? "is-dead" : ""}"
            type="button" data-master-runtime-focus-combatant="${escapeHtml(entry.entry_id || "")}">
            ${entry.portrait_url ? renderAvatar(entry.portrait_url,entry.name,"board-face") : `<span>${sceneTokenInitial(entry)}</span>`}
            <strong>${escapeHtml(entry.name || "Участник")}</strong>
            <small>Иниц. ${escapeHtml(String(entry.initiative || 0))} • HP ${escapeHtml(String(entry.hp_current || 0))}/${escapeHtml(String(entry.hp_max || 0))}</small>
          </button>
        `;
      }).join("") || `<span class="master-runtime-muted">Инициатива пока пуста</span>`}
    </div>
  `;
}

function renderCombatGameBoard(table, combat, canManage = false, embedded = false, vision = getGameBoardVisionContext(combat, canManage)) {
  return `
    <section class="master-runtime-game-board" data-master-runtime-game-board>
      <header class="master-runtime-game-board-toolbar">
        <div>

          <h3>${escapeHtml(combat.scene?.map_name || table.scene || table.title || "Сцена боя")}</h3>
          <p>${escapeHtml(combat.active ? `Раунд ${combat.round}` : "Подготовка поля")}</p>
        </div>
        <div class="master-runtime-game-board-actions">
          ${embedded ? `<button class="btn" type="button" data-master-runtime-action="open-table">К столу</button>` : `<button class="btn" type="button" data-master-runtime-action="close-game-board">К подготовке</button>`}
          ${canManage ? `<button class="btn" type="button" data-master-runtime-action="open-combat-setup">Подготовка</button>` : ""}
          ${renderDiceDrawer(table)}

        </div>
      </header>
      ${renderGameBoardInitiative(combat, canManage, vision)}
      ${canManage ? `<div class="gm-map-options"><details data-battle-disclosure="vision">
        <summary>Обзор · ${vision.mode === "gm" ? "вся сцена" : escapeHtml(vision.observer?.name || "выбери наблюдателя")}</summary>
        ${renderGameBoardVisionControls(combat, canManage, vision)}
        ${renderGameBoardVisionPanel(combat, canManage, vision)}
      </details>
      <button type="button" class="btn" data-master-runtime-action="edit-room-map">Редактор карты</button></div>` : ""}
      <div class="master-runtime-game-board-layout">
        <div class="master-runtime-game-board-map-panel">
          ${renderCombatSceneMap(combat, { compact: false, canManage, vision })}
          <div class="master-runtime-game-board-legend">
            <span><i class="ally"></i> союзник</span>
            <span><i class="hostile"></i> враг</span>
            <span><i class="turn"></i> текущий ход</span>

          </div>
        </div>
        ${embedded ? "" : renderBattleBoardInspector(table, canManage)}
      </div>
    </section>
  `;
}

function renderBattleCharacterView(table, entry, canManage) {
  if (!entry?.membership_id) return "";
  const member = safeArray(table.members).find((item) => String(item.id) === String(entry.membership_id));
  if (!member) return "";
  const own = String(getCurrentMember(table)?.id || "") === String(member.id);
  const mayView = (field) => canManage || own || isVisibleAccessValue(member.visibility[field]);
  const name = member.selected_character_name || member.nickname;
  const summary = [member.race, member.class_name, member.subclass, `Уровень ${member.level}`].filter(Boolean).join(" · ");
  const inventory = safeArray(member.inventory);
  return `
    ${mayView("sheet") ? `<details>
      <summary>Профиль и ЛСС · ${escapeHtml(name)}</summary>
      <p>${escapeHtml(summary)}</p>
      ${mayView("stats") ? `<p>КД ${entry.ac} · ХП ${entry.hp_current}/${entry.hp_max} · Скорость ${entry.speed} фт.</p>` : ""}
      ${own ? `<button class="btn" type="button" data-master-runtime-action="open-lss">Мой полный ЛСС</button>` : ""}
    </details>` : ""}
    ${mayView("inventory") ? `<details>
      <summary>Инвентарь · ${escapeHtml(name)}</summary>
      ${inventory.length ? `<ul>${inventory.map((item) => `<li>${escapeHtml(typeof item === "string" ? item : getMasterItemName(item))} · ${safeNumber(item?.quantity ?? item?.qty, 1)}</li>`).join("")}</ul>` : "<p>В этом столе нет сохранённых предметов.</p>"}
      ${own ? `<button class="btn" type="button" data-master-runtime-action="open-inventory">Мой полный инвентарь</button>` : ""}
    </details>` : ""}
  `;
}

function renderBattleBoardInspector(table, canManage, visibleTargets = table.combat.entries) {
  const selectedId = MASTER_ROOM_STATE.ui.selectedCombatEntryId;
  const selected = visibleTargets.find((entry) => entry.entry_id === selectedId);
  const canAct = canControlCombatEntry(table, getCurrentCombatEntry(table.combat), canManage);
  return `<div class="master-runtime-game-board-inspector">
    ${selected ? `<details name="room-turn" data-battle-disclosure="selection">
      <summary>Карточка участника</summary>
      ${canManage || canControlCombatEntry(table, selected) ? renderCombatSelectedPanel(table, canManage) : `<strong>${escapeHtml(selected?.name || "Участник")}</strong>`}
      ${renderBattleCharacterView(table, selected, canManage)}
    </details>` : ""}
    ${canAct ? `<details name="room-turn" data-battle-disclosure="movement">
      <summary>Движение</summary>
      ${renderCombatMovementPanel(table, canManage)}
    </details>` : ""}
  </div>`;
}

function isActiveBattleView(table, canManage) {
  return Boolean(table?.combat?.active && (!canManage || !MASTER_ROOM_STATE.ui.combatSetupOpen));
}

// Подготовка сцены: размещение объектов и правила поля отдельно от момента показа игрокам.
function renderSceneWorkshop(table,combat){
  const scene=normalizeCombatScene(combat.scene,table);
  const vision=getGameBoardVisionContext(combat,true);
  const step=scene.grid_size_ft;
  return `<section class="scene-workshop">
    <header>
      <div><small>Редактор карты · ${scene.width} × ${scene.height} фт. · клетка ${step} фт.</small>
      <h2>${escapeHtml(table.scene || scene.map_name)}</h2></div>
      ${combat.active ? '<button class="btn btn-primary" type="button" data-master-runtime-action="open-game-board">Вернуться к бою</button>' : ""}
      <button class="btn" type="button" data-master-runtime-action="open-table">К обзору</button>
      <button class="btn" type="button" data-master-runtime-action="open-combat-setup">Подготовка боя</button>
    </header>
    ${renderGameBoardEditorToolbar(table,combat,true)}
    <div class="scene-canvas" style="--ratio:${scene.width}/${scene.height};--gx:${100*step/scene.width}%;--gy:${100*step/scene.height}%">
      ${viewportControls()}
      <div class="scene-window" tabindex="0" aria-label="Поле сцены. Масштаб — Alt и колесо мыши">
        ${renderCombatSceneMap(combat,{compact:false,canManage:true,vision})}
      </div>
    </div>
    <aside>
      <small>${escapeHtml(scene.light)} · ${vision.mode==="gm"?"вся карта":escapeHtml(vision.observer?.name||"обзор героя")}</small>
      <details data-battle-disclosure="vision"><summary>Видимость и туман</summary>
        ${renderGameBoardVisionControls(combat,true,vision)}
        ${renderGameBoardVisionPanel(combat,true,vision)}
      </details>
      ${renderGameBoardSceneObjectsPanel(table,combat,true)}
    </aside>
  </section>`;
}
function renderCombatStage(table, canManage) {
  const combat = normalizeCombat(table.combat, table);
  table.combat = combat;

  if(canManage && MASTER_ROOM_STATE.ui.editingScene===table.id && MASTER_ROOM_STATE.ui.gameBoardOpen) return renderSceneWorkshop(table,combat);
  if (canManage) queueBestiaryBridgeLoad({ focusSelector: "#masterRuntimeEnemySearch" });
  const { allMonsters, monsters, selectedMonster } = getBestiaryMonsterSelection();
  if (isActiveBattleView(table, canManage)) {
    const current = getCurrentCombatEntry(combat);
    const canAct = canControlCombatEntry(table, current, canManage);
    const vision = getGameBoardVisionContext(combat, canManage);
    const visibleTargets = canManage ? combat.entries : getPlayerVisibleEntries(combat, vision);
    return `<div class="master-runtime-stage master-runtime-stage-combat master-runtime-stage-game-board">
      ${renderCombatModule({
        table, combat, canManage, canAct,
        gameBoard: renderCombatGameBoard(table, combat, canManage, true, vision),
        visibleTargetIds: canManage ? null : visibleTargets.map((entry) => entry.entry_id),
        reactionDecisionAllowed: canDecideMovementReaction(table, combat.reaction_queue),
        reactionCancelAllowed: canControlCombatEntry(table, current, canManage),
        mapTargetSelected: MASTER_ROOM_STATE.ui.selectedCombatTargetId,
        boardInspector: renderBattleBoardInspector(table, canManage, visibleTargets),
        logFilter: MASTER_ROOM_STATE.ui.combatLogFilter || "all",
        hideSecondary: Boolean(MASTER_ROOM_STATE.ui.combatHideSecondary),
        environment: combat.environment,
      })}
    </div>`;
  }

  if (MASTER_ROOM_STATE.ui.gameBoardOpen) {
    return `<div class="master-runtime-stage master-runtime-stage-combat master-runtime-stage-game-board">${renderCombatGameBoard(table, combat, canManage)}</div>`;
  }

  return `
    <div class="master-runtime-stage master-runtime-stage-combat master-runtime-stage-combat-round32">
      <div class="room-prep">
        <header><h2>${canManage ? "Подготовка боя" : "Поле боя"}</h2>
          <button type="button" class="btn btn-primary" data-master-runtime-action="open-game-board">${combat.active ? "Вернуться к бою" : "Открыть поле"}</button>
          ${canManage ? `<button type="button" class="btn" data-master-runtime-action="edit-room-map">Редактор карты</button>
          <button type="button" class="btn" data-master-runtime-action="start-combat">Собрать инициативу</button>` : ""}
          ${renderDiceDrawer(table)}
        </header>
        ${canManage ? `
        <details name="prep" data-battle-disclosure="roster" open>
          <summary>Участники · ${combat.entries.length}</summary>
          <div class="room-lineup">${combat.entries.map(m=>`<span>${escapeHtml(m.name)} · КД ${escapeHtml(String(m.ac ?? "—"))}</span>`).join("") || "Добавьте противников и соберите инициативу."}</div>
          <div class="room-prep-buttons">
            <button type="button" class="btn" data-master-runtime-action="open-lss">Мой персонаж</button>
            <button type="button" class="btn" data-master-runtime-action="open-inventory">Инвентарь</button>
            <button type="button" class="btn" data-master-runtime-action="open-map">Карта мира</button>
          </div>
        </details>
        <details name="prep" data-battle-disclosure="monsters">
          <summary>Добавить противника</summary>
          <button class="btn" type="button" data-master-runtime-action="add-enemy">Добавить вручную</button>
            <div class="master-runtime-bestiary-picker">
              <label>Поиск монстра
                <input id="masterRuntimeEnemySearch" placeholder="Имя, тип, источник" value="${escapeHtml(MASTER_ROOM_STATE.ui.bestiaryMonsterSearch || "")}">
              </label>
              <label>Монстр из Бестиария
                <select id="masterRuntimeEnemySelect">
                  ${renderMonsterOptions(monsters, selectedMonster ? getBestiaryEntryId(selectedMonster) : "", monsters.length ? "Выбрать монстра" : "Бестиарий пуст")}
                </select>
              </label>
              <div class="master-runtime-scene-contract-actions">
                <button class="btn btn-primary" type="button" data-master-runtime-action="add-selected-enemy" ${selectedMonster ? "" : "disabled"}>Добавить выбранного</button>
                <button class="btn" type="button" data-master-runtime-action="open-bestiary">Открыть Бестиарий</button>
                <button class="btn" type="button" data-master-runtime-action="refresh-bestiary-pool">Обновить пул</button>
              </div>
              <div class="master-runtime-bestiary-bridge-status" data-master-runtime-bestiary-status>${escapeHtml(getBestiaryBridgeStatusText())} • показано ${escapeHtml(String(monsters.length))} из ${escapeHtml(String(allMonsters.length))}</div>
            </div>
            <div data-master-runtime-bestiary-cards>${renderMonsterCards(monsters, selectedMonster ? getBestiaryEntryId(selectedMonster) : "")}</div>
            <div data-master-runtime-bestiary-summary-slot>${renderBestiaryMonsterSummary(selectedMonster)}</div>
        </details>
        <details name="prep" data-battle-disclosure="geometry"><summary>Размер карты, свет и позиции</summary>
          ${renderCombatSceneContractPanel(table, combat, canManage)}
        </details>
        ` : ""}
        <section class="master-runtime-combat-host">
          ${renderCombatModule({ combat, canManage, preparationOnly:true,
            logFilter: MASTER_ROOM_STATE.ui.combatLogFilter || "all",
            hideSecondary: Boolean(MASTER_ROOM_STATE.ui.combatHideSecondary) })}
        </section>
      </div>
    </div>
  `;
}

function renderJournalStage(table, canManage = false) {
  const allEvents = getVisibleMasterEvents(table, canManage);
  const actors = getMasterJournalActors(allEvents);
  const rows = renderMasterJournalRows(table, canManage);
  return `
    <div class="master-runtime-stage master-runtime-stage-journal master-runtime-stage-journal-filtered">
      <section class="master-runtime-panel master-runtime-journal-list-panel">
        <div class="master-runtime-panel-head"><span>Журнал стола</span><small data-master-journal-count>${escapeHtml(String(rows.visible.length))} из ${escapeHtml(String(rows.filtered.length))}</small></div>
        <div class="master-runtime-journal-toolbar">
          <label class="master-runtime-journal-search"><span>Поиск</span><input id="masterRuntimeJournalSearch" value="${escapeHtml(MASTER_ROOM_STATE.ui.journalQuery || "")}" placeholder="Участник, мув, атака, цель..."></label>
          <label><span>Участник</span><select id="masterRuntimeJournalActor"><option value="all">Все участники</option>${actors.map((actor) => `<option value="${escapeHtml(actor)}" ${MASTER_ROOM_STATE.ui.journalActor === actor ? "selected" : ""}>${escapeHtml(actor)}</option>`).join("")}</select></label>
          <button class="btn" type="button" data-master-journal-clear>Сбросить</button>
        </div>
        <div class="master-runtime-journal-filter-row">
          ${MASTER_JOURNAL_FILTERS.map((item) => `<button class="master-runtime-journal-filter ${MASTER_ROOM_STATE.ui.journalFilter === item.key ? "active" : ""}" type="button" data-master-journal-filter="${escapeHtml(item.key)}">${escapeHtml(item.label)}</button>`).join("")}
        </div>
        <div class="master-runtime-event-list large master-runtime-event-list-compact" data-master-journal-list>${rows.html}</div>
        <button class="btn master-runtime-journal-more" type="button" data-master-journal-more ${rows.visible.length >= rows.filtered.length ? "hidden" : ""}>Показать ещё (${Math.min(36, Math.max(0, rows.filtered.length - rows.visible.length))})</button>
      </section>
      <aside class="master-runtime-panel master-runtime-journal-details-panel">
        <div class="master-runtime-panel-head"><span>Детали события</span><small>${canManage ? "Все события" : "Доступные события"}</small></div>
        <div data-master-journal-details>${renderMasterJournalDetails(table, canManage)}</div>
      </aside>
    </div>
  `;
}

function renderSelectedEvent(table, canManage = false) {
  return renderMasterJournalDetails(table, canManage);
}


function noteScopeLabel(scope = "gm") {
  const value = displayText(scope, "gm").toLowerCase();
  if (value === "gm" || value === "master" || value === "private_gm") return "GM";
  if (value === "player" || value === "private" || value === "personal") return "Личная";
  if (value === "party") return "Партия";
  if (value === "public" || value === "open") return "Публичная";
  return value || "Заметка";
}

function renderNotesStage(table, canManage = false) {
  const notes = getVisibleMasterNotes(table, canManage);
  const user = getCurrentUser();
  const scopeOptions = canManage
    ? [["gm", "Только мастер"], ["party", "Партия"], ["public", "Публично"]]
    : [["player", "Личная заметка"], ["party", "Партия"]];
  return `
    <div class="master-runtime-stage master-runtime-stage-notes">
      <section class="master-runtime-panel master-runtime-notes-list-panel">
        <div class="master-runtime-panel-head">
          <span>${canManage ? "Заметки мастера" : "Заметки игрока"}</span>
          <small>${escapeHtml(String(notes.length))} видимых</small>
        </div>
        <div class="master-runtime-note-list">
          ${notes.length ? notes.map((note) => `
            <button class="master-runtime-note-card ${String(note.id) === String(MASTER_ROOM_STATE.ui.selectedNoteId) ? "active" : ""}" type="button" aria-expanded="${String(note.id) === String(MASTER_ROOM_STATE.ui.selectedNoteId)}" data-master-runtime-note="${escapeHtml(note.id)}">
              <span>${escapeHtml(noteScopeLabel(note.scope))}</span>
              <strong>${escapeHtml(note.title || "Заметка")}</strong>
              <small>${escapeHtml(String(note.id) === String(MASTER_ROOM_STATE.ui.selectedNoteId) ? note.text || "Без текста" : clampText(note.text || "Без текста", 120))}</small>
              <time>${escapeHtml(formatTime(note.updated_at || note.created_at))}</time>
            </button>
          `).join("") : `<div class="master-runtime-empty">Видимых заметок пока нет.</div>`}
        </div>
      </section>
      <aside class="master-runtime-panel master-runtime-note-editor-panel">
        <div class="master-runtime-panel-head">
          <span>Новая заметка</span>
          <small>${canManage ? "Мастер" : "Игрок"}</small>
        </div>
        <label>Заголовок<input id="masterRuntimeNoteTitle" placeholder="Например, разговор с кузнецом"></label>
        <label>Видимость
          <select id="masterRuntimeNoteScope">
            ${scopeOptions.map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join("")}
          </select>
        </label>
        <label>Текст<textarea id="masterRuntimeNoteText" rows="6" placeholder="Что важно запомнить?"></textarea></label>
        <button class="btn btn-primary" type="button" data-master-runtime-action="add-note">Сохранить заметку</button>
        <p class="master-runtime-muted">Личную запись видят автор и мастер. Запись для партии видят участники стола.</p>
      </aside>
    </div>
  `;
}

async function addMasterNote(table) {
  if (!table) return;
  const root = getSection("cabinet-masterroom");
  const title = trimText(root?.querySelector("#masterRuntimeNoteTitle")?.value || "");
  const text = trimText(root?.querySelector("#masterRuntimeNoteText")?.value || "");
  const requestedScope = trimText(root?.querySelector("#masterRuntimeNoteScope")?.value || "");
  const canManage = canManageTable(table);
  if (!title && !text) return showToast("Пустую заметку сохранять не будем");
  const user = getCurrentUser();
  const scope = canManage ? (requestedScope || "gm") : (requestedScope === "party" ? "party" : "player");
  const note = normalizeNotes([{
    title: title || "Заметка",
    text,
    scope,
    author_id: user?.id || user?.email || user?.nickname || "",
    author: user?.nickname || user?.email || (canManage ? "GM" : "Игрок"),
  }])[0];
  table.notes = [note, ...safeArray(table.notes)];
  emitMasterEvent({
    type: "note",
    title: canManage && scope === "gm" ? "GM заметка" : "Заметка стола",
    description: note.title,
    actor: note.author,
    scope: scope === "gm" ? "gm" : scope === "player" ? "player" : "party",
  });
  await persistMasterRoom();
  renderMasterRoom();
}

function renderInlineQuickActions(table, canManage) {
  // Round 37: старую широкую полосу “Команды сцены” отключили.
  // Контекстные действия теперь рендерятся в боевом rail или внутри конкретной вкладки,
  // чтобы не появлялась бесполезная линия над Master Room.
  void table;
  void canManage;
  return "";
}


function renderRestrictedStage(table, canManage = false) {
  return `
    <section class="master-runtime-panel master-runtime-restricted-stage">
      <div class="master-runtime-panel-head"><span>Скрытый слой</span><small>${canManage ? "GM" : "player"}</small></div>
      <p>Эта вкладка скрыта правилами видимости стола. Игрок видит только открытые части сцены, партии, боя, журнала и заметок.</p>
      ${canManage ? `<button class="btn" type="button" data-master-runtime-action="save-access">Открыть настройки доступов</button>` : `<button class="btn" type="button" data-master-runtime-action="open-journal">Открыть доступный журнал</button>`}
    </section>
  `;
}

function renderActiveStage(table, canManage) {
  if (!table) return renderLobby();
  if (!canSeeMasterTab(MASTER_ROOM_STATE.activeTab, table, canManage)) return renderRestrictedStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "party") return renderPartyStage(table, canManage);

  if (MASTER_ROOM_STATE.activeTab === "access") return renderAccessStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "traders") return renderTradersStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "grants") return renderGrantsStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "combat") return renderCombatStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "journal") return renderJournalStage(table, canManage);
  if (MASTER_ROOM_STATE.activeTab === "notes") return renderNotesStage(table, canManage);
  return renderTableOverview(table, canManage);
}

// Загрузка комнаты: старые локальные снимки и отдельные серверные механизмы общего стола.
export async function loadMasterRoom() {
  MASTER_ROOM_STATE.role = getCurrentRole();
  const ui = readUiState();
  MASTER_ROOM_STATE.activeTab = ui.activeTab || MASTER_ROOM_STATE.activeTab || "table";
  MASTER_ROOM_STATE.activeTableId = ui.activeTableId || MASTER_ROOM_STATE.activeTableId;
  MASTER_ROOM_STATE.ui.quickActionsOpen = false;
  MASTER_ROOM_STATE.ui.diceDrawerOpen = Boolean(ui.diceDrawerOpen);
  MASTER_ROOM_STATE.ui.combatLogFilter = ui.combatLogFilter || MASTER_ROOM_STATE.ui.combatLogFilter || "all";
  MASTER_ROOM_STATE.ui.combatHideSecondary = Boolean(ui.combatHideSecondary);
  MASTER_ROOM_STATE.ui.journalFilter = ui.journalFilter || MASTER_ROOM_STATE.ui.journalFilter || "all";
  MASTER_ROOM_STATE.ui.journalActor = ui.journalActor || MASTER_ROOM_STATE.ui.journalActor || "all";
  MASTER_ROOM_STATE.ui.combatSetupOpen = Boolean(ui.combatSetupOpen);
  MASTER_ROOM_STATE.ui.gameBoardOpen = Boolean(ui.gameBoardOpen);
  MASTER_ROOM_STATE.ui.gameBoardVisionMode = ui.gameBoardVisionMode === "token" ? "token" : "gm";
  MASTER_ROOM_STATE.ui.gameBoardVisionObserverId = displayText(ui.gameBoardVisionObserverId, "");

  let data = null;
  let source = "local";

  // Не пробуем несуществующие URL. Если backend-sync включат позже — достаточно одного
  // реального GET /gm/master-room, без каскада 404/405 в DevTools.
  if (MASTER_ROOM_API_SYNC_ENABLED) {
    data = await apiGet("/gm/master-room");
    source = data ? "api" : "local";
  }

  if (!data) {
    data = loadLocal();
    source = "local";
  }

  const tables = Array.isArray(data) ? data : safeArray(data?.tables);
  MASTER_ROOM_STATE.tables = tables.map(normalizeTable);
  if (getToken()) {
    const shared = data === null ? await apiGet("/gm/master-room") : data;
    for (const raw of safeArray(shared?.tables)) {
      if (!raw.combat?.scene_grid?.opportunity_attacks) continue;
      MASTER_ROOM_STATE.tables.push(normalizeSharedTable(raw));
    }
  }
  MASTER_ROOM_STATE.loaded = true;
  MASTER_ROOM_STATE.source = MASTER_ROOM_STATE.tables.length ? source : "empty";

  if (String(MASTER_ROOM_STATE.activeTableId || "") !== MASTER_ROOM_LOBBY_ID) {
    if (!MASTER_ROOM_STATE.activeTableId || !MASTER_ROOM_STATE.tables.some((table) => String(table.id) === String(MASTER_ROOM_STATE.activeTableId))) {
      MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_STATE.tables[0]?.id || null;
    }
  }

  return MASTER_ROOM_STATE.tables;
}

export async function saveMasterRoom() {
  return persistMasterRoom();
}

export function getMasterRoomData() {
  return {
    tables: MASTER_ROOM_STATE.tables,
    activeTableId: MASTER_ROOM_STATE.activeTableId,
    activeTab: MASTER_ROOM_STATE.activeTab,
    source: MASTER_ROOM_STATE.source,
  };
}

export function setMasterRoomData(payload = {}) {
  MASTER_ROOM_STATE.tables = safeArray(payload.tables).map(normalizeTable);
  MASTER_ROOM_STATE.activeTableId = payload.activeTableId || MASTER_ROOM_STATE.tables[0]?.id || null;
  MASTER_ROOM_STATE.activeTab = payload.activeTab || MASTER_ROOM_STATE.activeTab || "table";
  MASTER_ROOM_STATE.loaded = true;
  MASTER_ROOM_STATE.source = payload.source || "manual";
  renderMasterRoom();
}

export function clearMasterRoomData() {
  MASTER_ROOM_STATE.tables = [];
  MASTER_ROOM_STATE.activeTableId = null;
  MASTER_ROOM_STATE.loaded = true;
  MASTER_ROOM_STATE.source = "empty";
  saveLocal();
  renderMasterRoom();
}

export async function createMasterTable(payload = {}) {
  const fort = (payload.scene_preset ?? document.querySelector("#local-start-map")?.value ?? "river-fort") === "river-fort";
  let scene_state = {};
  if (fort) {
    const response = await fetch("/static/river-fort.json");
    if (!response.ok) throw new Error("Карта недоступна. Выберите пустое поле или повторите попытку.");
    scene_state = {...await response.json(), map_name:"Переправа", map_url:"/static/images/river-fort.png"};
  }
  const currentUser = getCurrentUser();
  const table = normalizeTable({
    id: makeId("table"),
    title: payload.title || "Новый стол",
    token: payload.token || makeToken(),
    campaign: payload.campaign || "Кампания",
    scene_state,
    scene: fort && (!payload.scene || payload.scene === "Стартовая сцена") ? "Переправа" : payload.scene || "Стартовая сцена",
    scene_description: payload.scene_description || payload.description || "",
    owner_user_id: currentUser?.id || currentUser?.email || "owner",
    owner_label: currentUser?.nickname || currentUser?.email || "GM",
    members: [memberFromCurrentUser()],
    events: [],
  });
  MASTER_ROOM_STATE.tables = [table, ...MASTER_ROOM_STATE.tables];
  MASTER_ROOM_STATE.activeTableId = table.id;
  MASTER_ROOM_STATE.activeTab = "table";
  emitMasterEvent({ type: "table", title: "Создан стол", description: table.title, actor: table.owner_label });
  await persistMasterRoom();
  renderMasterRoom();
  return table;
}

export async function deleteMasterTable(tableId) {
  const id = String(tableId || "");
  const table = MASTER_ROOM_STATE.tables.find((item) => String(item.id) === id);
  if (!table) {
    showToast("Стол уже удалён или не найден");
    return false;
  }
  if (!canManageTable(table)) {
    showToast("Удалить стол может только GM или владелец");
    return false;
  }

  // Когда серверная синхронизация будет включена, сначала удаляем запись в БД.
  // Локальные временные id вида table_... на backend не отправляем.
  const isBackendId = /^\d+$/.test(id);
  if (MASTER_ROOM_API_SYNC_ENABLED && isBackendId) {
    const result = await apiWrite(`/gm/tables/${encodeURIComponent(id)}`, {}, ["DELETE"]);
    if (!result) {
      showToast("Backend не подтвердил удаление стола");
      return false;
    }
  }

  MASTER_ROOM_STATE.tables = MASTER_ROOM_STATE.tables.filter((item) => String(item.id) !== id);
  MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_LOBBY_ID;
  MASTER_ROOM_STATE.activeTab = "table";
  MASTER_ROOM_STATE.ui.selectedMemberId = "";
  MASTER_ROOM_STATE.ui.selectedCombatEntryId = "";
  MASTER_ROOM_STATE.ui.selectedCombatTargetId = "";
  MASTER_ROOM_STATE.ui.selectedEventId = "";
  MASTER_ROOM_STATE.ui.selectedNoteId = "";

  // persistMasterRoom сохраняет local-first состояние. Для backend-id выше запись
  // уже удалена отдельным DELETE, поэтому повторный bulk-save не требуется.
  await persistMasterRoom();
  if(!table.sharedCombatId)forgetScene(getStorageKey()+":"+table.id).catch(()=>showToast("Не удалось удалить локальный фон"));
  showToast(`Стол «${table.title || "Без названия"}» удалён`);
  renderMasterRoom();
  return true;
}

export function selectMasterTable(tableId) {
  MASTER_ROOM_STATE.activeTableId = tableId;
  writeUiState();
  renderMasterRoom();
}

function captureMasterViewport(focusSelector = "") {
  if (typeof document === "undefined") return null;
  const root = getSection("cabinet-masterroom");
  const active = document.activeElement;
  const activeSelector = focusSelector || (active?.id ? `#${active.id}` : "");
  return {
    winX: typeof window !== "undefined" ? window.scrollX : 0,
    winY: typeof window !== "undefined" ? window.scrollY : 0,
    docTop: document.scrollingElement?.scrollTop || 0,
    rootTop: root?.scrollTop || 0,
    parentTop: root?.parentElement?.scrollTop || 0,
    activeSelector,
    selectionStart: Number.isFinite(active?.selectionStart) ? active.selectionStart : null,
    selectionEnd: Number.isFinite(active?.selectionEnd) ? active.selectionEnd : null,
  };
}

function restoreMasterViewport(snapshot = null) {
  if (!snapshot || typeof document === "undefined") return;
  const apply = () => {
    const root = getSection("cabinet-masterroom");
    if (document.scrollingElement) document.scrollingElement.scrollTop = snapshot.docTop || 0;
    if (root) root.scrollTop = snapshot.rootTop || 0;
    if (root?.parentElement) root.parentElement.scrollTop = snapshot.parentTop || 0;
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") window.scrollTo(snapshot.winX || 0, snapshot.winY || 0);
    if (snapshot.activeSelector) {
      const next = getSection("cabinet-masterroom")?.querySelector(snapshot.activeSelector);
      if (next && typeof next.focus === "function") {
        next.focus({ preventScroll: true });
        if (typeof next.setSelectionRange === "function") {
          const start = snapshot.selectionStart ?? String(next.value || "").length;
          const end = snapshot.selectionEnd ?? start;
          try { next.setSelectionRange(start, end); } catch (_) {}
        }
      }
    }
  };
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(apply);
  else setTimeout(apply, 0);
}

function renderMasterRoomStable(focusSelector = "") {
  const snapshot = captureMasterViewport(focusSelector);
  renderMasterRoom();
  restoreMasterViewport(snapshot);
}

// Адаптация серверного стола в UI: sharedCombatId связывает его с сервером, а sharedCombat содержит полученный снимок.
function normalizeSharedTable(raw) {
  const table = normalizeTable({ ...raw, id: `shared:${raw.id}` });
  table.sharedCombatId = raw.id;
  table.sharedCombat = raw.combat;
  table.sharedCanManage = raw.viewer_can_manage;
  return table;
}

function openSharedTable(raw) {
  const table = normalizeSharedTable(raw);
  MASTER_ROOM_STATE.tables = [table, ...MASTER_ROOM_STATE.tables.filter((item) => item.id !== table.id)];
  selectMasterTable(table.id);
}

let sharedCombatPoll = null;

// Получаем новый снимок общего боя; обновляем активный стол только если пришла более свежая ревизия.
async function refreshSharedCombat(table) {
  const snapshot = await apiGet(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`);
  if (!snapshot || getActiveTable() !== table || snapshot.revision <= table.sharedCombat.revision) return;
  table.sharedCombat = snapshot;
  const root = getSection("cabinet-masterroom");
  if (root?.querySelector("[data-master-shared-combat]") && root.getClientRects().length) renderMasterRoom();
}

function renderSharedAttackRows(options, targets, limit) {
  const weapons = options.map(({index,name,reach,normal_range,long_range}) =>
    `<option value="${index}">${escapeHtml(name)} · ${normal_range ? `${normal_range}/${long_range}` : reach} фт.</option>`
  ).join("");
  const choices = targets.map((entry) => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}${entry.next_attack_advantage ? " · преимущество следующей атаки" : ""}${entry.paralyzed ? " · паралич" : ""}</option>`).join("");
  return Array.from({ length: limit }, (_, index) => `
    <div class="master-runtime-actions-row" data-shared-strike>
      <label>${limit > 1 ? `Атака ${index + 1}` : "Атака"} <select data-shared-attack-index>${weapons}</select></label>
      <label>Цель <select data-shared-attack-target>
        ${index ? '<option value="">Пропустить эту атаку</option>' : ''}${choices}
      </select></label>
      <output class="shared-shot-info" data-shot-info hidden></output>
    </div>
  `).join("");
}

function renderSharedSpellTargets(entries, actor, mode, alliesOnly = true, selfOnly = false, allowDowned = false, eligibleIds = null) {
  return entries.filter((entry) => entry.scene_state && (!eligibleIds || eligibleIds.includes(entry.entry_id)) && (!selfOnly || entry.entry_id === actor?.entry_id) && (mode === "heal" || allowDowned || (entry.hp_current !== 0 && !entry.down)) &&
    (mode === "dispel" || mode === "projectiles" || mode === "roll_buff" || (mode === "effect" && !alliesOnly) || (["effect", "heal"].includes(mode) ? entry.entry_type === actor?.entry_type : entry.entry_id !== actor?.entry_id)))
    .sort((a, b) => ["effect", "heal", "roll_buff"].includes(mode) ? 0 :
      Number(a.entry_type === actor?.entry_type) - Number(b.entry_type === actor?.entry_type))
    .map((entry) => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}${mode === "heal" && (entry.down || entry.hp_current === 0) ? " · 0 ХП" : ""}</option>`).join("");
}

function renderSharedReroll(result) {
  const reroll = result?.reroll;
  return reroll ? ` · ${escapeHtml(reroll.name)}: ${reroll.from} → ${reroll.to}` : "";
}

function renderSharedAttackResult(attack) {
  if(attack.countered) return `${escapeHtml(attack.attack_name)} · прервано контрзаклинанием`;
  if(attack.dispelled!=null) return `${escapeHtml(attack.attack_name)} · снято эффектов: ${Number(attack.dispelled)}`;
  const reroll = renderSharedReroll(attack);
  if (attack.ground_control) return `${escapeHtml(attack.attack_name)} · сложная местность`;
  if (attack.ground_escape) return `Освобождение · ${attack.total} против Сл ${attack.dc} · ${attack.saved ? "успех" : "провал"}`;
  if (attack.area_damage) {
    const details = safeArray(attack.area_outcomes).map(({name, saved, damage, moved_ft}) =>
      `${escapeHtml(name)} · ${saved ? "спасбросок пройден" : "спасбросок провален"} · урон ${damage}${moved_ft!=null?` · сдвиг ${moved_ft} фт.`:""}`);
    return `${escapeHtml(attack.attack_name)}${details.length ? ` · ${details.join(" / ")}` : ""}`;
  }
  if (attack.turned_creatures) {
    return `${escapeHtml(attack.attack_name)}${Number.isInteger(attack.affected_count) ? ` · изгнано ${attack.affected_count}` : ""}`;
  }
  if (Array.isArray(attack.projectiles)) {
    const targets = attack.projectiles.map(({name, count, damage, blocked}) =>
      `${escapeHtml(name)} · снарядов ${count} · ${blocked ? "заблокированы" : `урон ${damage}`}`);
    return `${escapeHtml(attack.attack_name)} · ${targets.join(" / ")}`;
  }
  if (attack.moved_mark) return `${escapeHtml(attack.attack_name)} · метка перенесена`;
  if (attack.marked) return `${escapeHtml(attack.attack_name)} · преимущество на атаки по цели`;
  if (attack.swim_check) {
    return `Бурная вода · Атлетика ${attack.total} против Сл ${attack.dc} · ${attack.success ? "Удалось проплыть" : "Течение остановило движение"} · расход ${attack.cost} фт.`;
  }
  if (attack.climb_check) {
    return `Атлетика ${attack.total} против Сл ${attack.dc} · ${attack.success ? "Переход выполнен" : "Не удалось зацепиться"} · расход ${attack.cost} фт.`;
  }
  if (attack.search_check) {
    return `Поиск · Внимательность ${attack.total} · ${attack.found ? "Обнаружена позиция" : "Новых следов нет"}${reroll}`;
  }
  if (attack.hide_check) {
    return `Скрытность · Скрытность ${attack.total} · ${attack.hidden ? "удалось скрыться" : "противники заметили"}${reroll}`;
  }
  if (attack.first_aid) {
    return `Первая помощь · Медицина ${attack.total} против Сл 10 · ${attack.saved ? "союзник стабилен" : "проверка провалена"}${reroll}`;
  }
  if (Number.isInteger(attack.healing)) {
    return `${escapeHtml(attack.attack_name)} · восстановлено ${attack.healing} ХП${attack.raised ? " · пришёл в сознание" : ""}${Number.isInteger(attack.uses_remaining) ? ` · осталось использований ${attack.uses_remaining}` : ""}`;
  }
  if (attack.hp_max_bonus) {
    return `${escapeHtml(attack.attack_name)} · +${attack.hp_max_bonus} к текущим и максимальным ХП · целей: ${attack.affected_count}`;
  }
  if (Number.isInteger(attack.affected_count)) {
    const saves = safeArray(attack.target_saves);
    const result = saves.length ? ` · спаслись ${saves.filter((row) => row.saved).length} из ${saves.length}` : "";
    return `${escapeHtml(attack.attack_name)} · целей под эффектом: ${attack.affected_count}${result}`;
  }
  if (attack.effect_applied && !attack.damage && !attack.total) {
    return `${escapeHtml(attack.attack_name)} · эффект наложен на ${attack.effect_applied} р.`;
  }
  if (attack.maneuver) {
    const contest = Number.isInteger(attack.total) ? ` · ${attack.total} против ${attack.defense_total}` : "";
    const movement = attack.maneuver === "shove_push" && attack.success
      ? (attack.moved_ft ? ` · сдвиг ${attack.moved_ft} фт.` : " · путь перекрыт") : "";
    return `${escapeHtml(attack.attack_name)} · ${attack.success ? "успех" : "неудача"}${contest}${movement}`;
  }
  if (attack.skipped) return `${escapeHtml(attack.attack_name)} · ${attack.out_of_reach ? "цель вышла из досягаемости" : "цель уже выбыла"}`;
  if (typeof attack.saved === "boolean") {
    return `${escapeHtml(attack.attack_name)} · спасбросок ${attack.saved ? "пройден" : "провален"} · ${attack.total} против Сл ${attack.dc} · урон ${attack.damage}${attack.cover_bonus ? ` · укрытие +${attack.cover_bonus} к спасброску` : ""}${attack.condition_applied === "paralyzed" ? " · паралич" : ""}${reroll}`;
  }
  const nextAttackText = attack.grants_next_attack_advantage ? " · следующая атака по цели с преимуществом" :
    attack.next_attack_advantage ? ` · израсходовано преимущество: ${escapeHtml(attack.next_attack_advantage)}` : "";
  const rollText = attack.advantage_cancelled ? " · преимущество и помеха отменились" :
    attack.roll_mode === "advantage" ? ` · преимущество${attack.ally_advantage ? ": союзник рядом с целью" : attack.hidden_advantage ? ": атака из засады" : attack.marked_advantage ? ": Обет вражды" : ""}` :
    attack.disadvantage ? ` · помеха: ${escapeHtml(attack.disadvantage)}` : "";
  const followup = attack.on_hit_save;
  const saveText = followup ? ` · спасбросок ${followup.total} против Сл ${followup.dc}: ${followup.saved ? "успех" : "провал"}${followup.condition === "prone" ? " · цель сбита с ног" : ""}${renderSharedReroll(followup)}` : "";
  const rollBonusText = attack.roll_bonus ? ` · поправка к броску ${attack.roll_bonus > 0 ? "+" : "−"}${Math.abs(attack.roll_bonus)}` : "";
  const rider = attack.melee_hit_rider;
  const riderText = !rider ? "" : ` · ${escapeHtml(rider.name)}: ${rider.damage} доп. урона` +
    (rider.saved === true ? " · спасбросок пройден" : rider.saved === false ?
      ` · спасбросок провален · толчок ${rider.moved_ft} фт.${rider.prone ? " · цель сбита с ног" : ""}` : "");
  const hand = attack.open_hand;
  const handText = !hand ? "" : hand.effect === "no_reactions" ? " · цель не может реагировать" :
    hand.saved ? ` · спасбросок ${hand.total} против Сл ${hand.dc} пройден` :
    hand.effect === "prone" ? ` · цель сбита с ног (Сл ${hand.dc})` : ` · цель оттолкнута на ${hand.moved_ft} фт. (Сл ${hand.dc})`;
  const colossusText = attack.colossus_damage > 0 ? ` · Убийца колоссов +${attack.colossus_damage} к броску урона` : "";
  const markText = attack.mark_damage > 0 ? ` · метка +${attack.mark_damage} к броску урона` : "";
  const smiteText = attack.smite_damage > 0 ? ` · Божественная кара +${attack.smite_damage} к броску урона излучением` : "";
  const surpriseText = attack.surprise_damage > 0 ? ` · внезапная атака +${attack.surprise_damage} к броску урона` : "";
  const extraText = attack.ally_hit_damage > 0 ? ` · от соседства +${attack.ally_hit_damage} к броску урона` : "";
  const reductionText = attack.damage_reduced > 0 ? ` · снижено на ${attack.damage_reduced}` : "";
  const returnText = attack.projectile_return ? ` · ${renderSharedAttackResult(attack.projectile_return)}` :
    attack.projectile_caught ? " · снаряд пойман" : "";
  return `${escapeHtml(attack.attack_name)} · ${attack.critical ? "Критическое попадание" : attack.hit ? "Попадание" : "Промах"} · бросок ${attack.total}${attack.hit ? ` · урон ${attack.damage}` : ""}${attack.cover_bonus ? ` · укрытие +${attack.cover_bonus} КД` : ""}${reductionText}${returnText}${rollText}${extraText}${surpriseText}${smiteText}${markText}${colossusText}${saveText}${riderText}${handText}${rollBonusText}${reroll}${nextAttackText}`;
}

const SHARED_BESTIARY_STAT_OVERRIDES = {
  // The parsed card drops the numbers from Skills and Senses.
  "monster_mm14_гоблин_goblin": { stealth_modifier: 6, darkvision_ft: 60 },
};

function buildSharedBestiaryEnemy(entry) {
  const summary = buildBestiaryCombatSummary(entry);
  const statFallback = SHARED_BESTIARY_STAT_OVERRIDES[summary.id];
  const attacks = summary.attacks.flatMap((attack) => {
    if (!attack.damage_dice) return [];
    const base = {
      name: attack.name, attack_bonus: attack.attack_bonus, damage_dice: attack.damage_dice,
      damage_type: attack.damage_type,
    };
    if (attack.save?.ability && /(?:иначе[^.!?]{0,80}(?:сбивается с ног|падает ничком)|or (?:be|fall) knocked prone)/i.test(attack.text)) {
      base.on_hit_save = { ability: attack.save.ability, dc: attack.save.dc, condition: "prone" };
    }
    const options = [];
    if (attack.attack_type !== "ranged" && attack.reach_ft > 0) {
      options.push({ ...base, attack_type: "melee", reach_ft: attack.reach_ft });
    }
    const short = attack.targeting.range_ft;
    const long = attack.targeting.range_long_ft || short;
    if (attack.attack_type !== "melee" && short > 0) {
      options.push({ ...base, name: attack.attack_type === "melee_or_ranged" ? `${base.name} (бросок)` : base.name,
        attack_type: "ranged", range_ft: short, range_long_ft: long,
        catchable_projectile: attack.catchable_projectile ?? /^(?:(?:длинный|короткий) лук|(?:л[её]гкий|тяж[её]лый|ручной) арбалет|праща|дротик|кинжал|метательное копь[её]|longbow|shortbow|(?:light |heavy |hand )?crossbow|sling|dart|dagger|javelin)$/iu.test(attack.name.trim()),
      });
    }
    return options;
  });
  const sameKind = summary.multiattacks.some((profile) =>
    /совершает две рукопашные атаки или две дальнобойные атаки\.?$/i.test(profile.source_text.trim())
  ) && attacks.some((attack) => attack.attack_type === "melee") && attacks.some((attack) => attack.attack_type === "ranged");
  const allyTrait = summary.traits.find((trait) =>
    /с преимуществом броски атаки[^.!?]+союзник[^.!?]+в пределах\s*\d+\s*(?:фут|фт)[^.!?]+этого существа[^.!?]+дееспособен/i.test(trait.text)
  );
  const allyRadius = Number(allyTrait?.text.match(/в пределах\s*(\d+)/i)?.[1] || 0);
  const guardedHit = summary.traits.map((trait) => trait.text.match(
    /один раз в ход[^.!?]+дополнительный урон\s*\d+\s*\((\d+\s*[кd]\s*\d+)\)[^.!?]+попал атакой оружием[^.!?]+в пределах\s*(\d+)\s*(?:фут|фт)[^.!?]+дееспособного союзника/i
  )).find(Boolean);
  const surpriseDamage = summary.traits.map((trait) => trait.text.match(
    /заста[её]т врасплох[^.!?]+попадает[^.!?]+в первом раунде[^.!?]+\((\d+\s*[кd]\s*\d+)\)\s*урона/i
  )).find(Boolean);
  const walk = summary.speed_raw.match(/(?:^|[,;])\s*(\d+)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft)/i);
  return {
    name: summary.name, hp_max: summary.hp, ac: summary.ac, initiative: summary.initiative, source: "bestiary",
    swim_ft: Number(summary.speed_raw.match(/(?:плавание|плавает|swim)\s*:?\s*(\d+)/i)?.[1] || 0),
    enemy_ref: summary.id, size: displayText(summary.size, "medium").slice(0, 60), creature_type: displayText(summary.type, "").slice(0, 80), speed_ft: walk ? Number(walk[1]) : summary.speed_raw ? 0 : 30,
    darkvision_ft: summary.senses_contract.darkvision_ft || statFallback?.darkvision_ft || 0, abilities: summary.abilities, attacks,
    d20_rerolls: safeArray(entry.d20_rerolls),
    zero_hp_guards: safeArray(entry.zero_hp_guards),
    spell_slots: safeArray(entry.spell_slots),
    spells: safeArray(entry.spells).filter((row) => row?.mode).slice(0, 100),
    inorganic: entry.inorganic === true || entry.statblock?.inorganic === true,
    area_damage_actions: safeArray(entry.area_damage_actions),
    damage_reactions: safeArray(entry.damage_reactions),
    attacks_per_action: sameKind ? 2 : 1, multiattack_same_kind: sameKind,
    bonus_disengage: [...summary.traits, ...summary.bonus_actions].some((action) =>
      /бонусным действием[^.!?]*отход/i.test(action.text)
    ),
    bonus_approach: [...summary.traits, ...summary.bonus_actions].some((action) =>
      /бонусным действием[^.!?]*вплоть до показателя своей скорости[^.!?]*по направлению к враждебному существу[^.!?]*видеть/i.test(action.text)
    ),
    bonus_hide: [...summary.traits, ...summary.bonus_actions].some((action) =>
      /бонусным действием[^.!?]*засад/i.test(action.text)
    ),
    stealth_modifier: Number(summary.skills.join(" ").match(/скрытность\s*([+-]\d+)/i)?.[1] ?? statFallback?.stealth_modifier ?? summary.ability_modifiers.dex ?? 0),
    passive_perception: summary.senses_contract.passive_perception || (10 + (summary.ability_modifiers.wis || 0)),
    attack_advantage_ally_radius_ft: allyRadius,
    surprise_damage_dice: surpriseDamage ? normalizeBestiaryDice(surpriseDamage[1]) : null,
    ally_hit_damage: guardedHit ? { damage_dice: normalizeBestiaryDice(guardedHit[1]), radius_ft: Number(guardedHit[2]) } : null,
  };
}

function renderSharedInitiative(entries, { canManage, ownId, activeId, inspectedId }) {
  const phaseLabels = { past: "Ходил", current: "Ходит сейчас", upcoming: "В очереди", out: "Вне очереди" };
  return `<ol class="shared-initiative" aria-label="Очередь ходов" data-shared-initiative>
    ${entries.map((entry) => {
      const current = entry.entry_id === activeId;
      const phase = entry.initiative_next ? (entry.initiative_phase === "past" ? "Следующий раунд · ходит первым" : "Ходит следующим") :
        phaseLabels[entry.initiative_phase] || phaseLabels.upcoming;
      const name = displayName(entry.name, "Участник");
      const content = `${renderAvatar(entry.portrait_url, name, "shared-initiative-portrait")}
        <span class="shared-initiative-label"><strong>${escapeHtml(name)}</strong><small>${phase}${entry.entry_id === ownId ? " · вы" : ""}</small></span>`;
      return `<li data-shared-phase="${entry.initiative_phase || "upcoming"}" data-shared-next="${entry.initiative_next === true}" ${current ? 'aria-current="step"' : ""}>
        ${canManage ? `<button type="button" class="shared-initiative-card" data-shared-inspect="${escapeHtml(entry.entry_id)}"
          aria-pressed="${entry.entry_id === inspectedId}">${content}</button>` : `<div class="shared-initiative-card">${content}</div>`}
      </li>`;
    }).join("")}
    ${!activeId && !canManage ? '<li class="shared-initiative-hidden" aria-current="step">Сейчас ход невидимого участника</li>' : ""}
  </ol>`;
}

function renderSharedResources(entry, blocked) {
  if (!entry?.turn_resources) return "";
  const turn = entry.turn_resources;
  const slots = safeArray(entry.spell_slots);
  const pools = safeArray(entry.class_resources ?? entry.class_actions).filter(pool => pool.total != null && pool.remaining != null);
  const stateCell = (label, available, reaction = false) => `<div ${reaction ? "data-reaction-stat" : "data-dock-stat"} data-available="${available && (!blocked || reaction)}">
    <dt>${label}</dt><dd>${!available ? "Потрачено" : blocked && !reaction ? "Недоступно" : "Доступно"}</dd></div>`;
  return `<div class="shared-combat-resources" data-shared-resources>
    <dl class="shared-resource-grid">
      <div><dt>ХП</dt><dd>${entry.hp_current}/${entry.hp_max}${entry.temp_hp ? ` + ${entry.temp_hp} врем.` : ""}</dd></div>
      ${entry.swim_ft ? `<div><dt>Плавание</dt><dd>${turn.swim_remaining || 0} фт.</dd></div>` : ""}
      <div data-dock-stat><dt>Движение</dt><dd>${blocked ? "Недоступно" : `${turn.movement_remaining ?? 0} фт.`}</dd></div>
      ${stateCell("Действие", turn.action_available)}
      ${stateCell("Бонусное", turn.bonus_action_available)}
      ${stateCell("Реакция", turn.reaction_available && !safeArray(entry.condition_keys).includes("surprised") &&
        entry.hp_current > 0 && !safeArray(entry.debuffs).some((effect) => ["no_reactions", "turned"].includes(effect.mechanic)), true)}
    </dl>
    ${slots.length || pools.length ? `<dl class="shared-resource-grid shared-resource-pools">
      ${slots.map((slot) => `<div><dt>Ячейки · круг ${slot.level}</dt><dd>${slot.remaining}/${slot.total}</dd></div>`).join("")}
      ${pools.map((pool) => `<div data-shared-resource="${escapeHtml(pool.id)}"><dt>${escapeHtml(pool.id === "flurry_of_blows" ? "Ки" : pool.id === "vow_of_enmity" ? "Божественный канал" : pool.name)}</dt><dd>${pool.remaining}/${pool.total}</dd></div>`).join("")}
    </dl>` : ""}
  </div>`;
}

function sharedFootprintFits(grid, actor, x, y) {
  const edge = (getCombatEntryFootprintCells(actor) - 1) * grid.grid_size_ft;
  return x >= 0 && y >= 0 && x + edge <= grid.width && y + edge <= grid.height;
}

function sharedFootprintOccupied(entries, actor, x, y, step) {
  const extent = (getCombatEntryFootprintCells(actor) - 1) * step;
  return entries.some((entry) => {
    if (entry.entry_id === actor.entry_id || !entry.scene_state) return false;
    const point = entry.scene_state;
    const otherExtent = (getCombatEntryFootprintCells(entry) - 1) * step;
    return Math.max(point.x - x - extent, x - point.x - otherExtent,
      point.y - y - extent, y - point.y - otherExtent,
      Math.abs((point.z || 0) - (actor.scene_state.z || 0))) < step;
  });
}

function findSharedMapRoute(grid, entries, actor, destination, dragged = null, stationary = null) {
  const size = grid.grid_size_ft;
  const origin = actor.scene_state;
  const walking = actor.turn_resources.movement_remaining || 0;
  const swimming = actor.turn_resources.swim_remaining || 0;
  const range = Math.max(walking, swimming);
  const key = (x, y) => `${x}:${y}`;
  const start = [Math.round(origin.x / size), Math.round(origin.y / size)];
  const [goalX, goalY] = destination;
  const inside = (x, y) => sharedFootprintFits(grid, actor, x * size, y * size);
  const estimate = (x, y) => (Math.abs(goalX - x) + Math.abs(goalY - y)) * size;
  if (!inside(goalX, goalY) || estimate(...start) > range || !estimate(...start)) return null;
  const side = getCombatEntryFootprintCells(actor);
  const walls = safeArray(grid.walls).filter((wall) => wall.blocks_movement);
  const solid = new Set(safeArray(grid.solidCells).map(([x,y])=>key(x,y)));
  const difficult = new Set(safeArray(grid.difficult_cells).map(([x,y]) => key(x,y)));
  const blocked = new Set([...safeArray(grid.blocked_edges), ...safeArray(grid.doors).filter(d=>d.state!=="open").map(d=>[d.a,d.b])].flatMap(([from,to]) => [
    `${key(...from)}/${key(...to)}`, `${key(...to)}/${key(...from)}`,
  ]));
  const crossesWall = (fromX, fromY, toX, toY) =>
    blocked.has(`${key(fromX, fromY)}/${key(toX, toY)}`) ||
    walls.some((wall) => fromX !== toX ? wall.x1 === wall.x2 &&
      Math.min(fromX, toX) * size < wall.x1 && wall.x1 < Math.max(fromX, toX) * size &&
      Math.min(wall.y1, wall.y2) <= toY * size && toY * size <= Math.max(wall.y1, wall.y2) :
      wall.y1 === wall.y2 && Math.min(fromY, toY) * size < wall.y1 && wall.y1 < Math.max(fromY, toY) * size &&
      Math.min(wall.x1, wall.x2) <= toX * size && toX * size <= Math.max(wall.x1, wall.x2));
  const footprintOffsets = Array.from({ length: side * side }, (_, i) => [i % side, Math.floor(i / side)]);
  const obstacles = dragged ? entries.filter(e => e.entry_id !== actor.entry_id && e.entry_id !== dragged.entry_id) : entries;
  const bodies = [{entry: actor, ox: 0, oy: 0}];
  if (dragged) bodies.push({entry: dragged, ox: (dragged.scene_state.x - origin.x) / size,
    oy: (dragged.scene_state.y - origin.y) / size});
  function blockedBody({entry, ox, oy}, x, y, dx, dy) {
    x += ox;
    y += oy;
    if (!sharedFootprintFits(grid, entry, x * size, y * size) ||
        sharedFootprintOccupied(obstacles, entry, x * size, y * size, size)) return true;
    const width = getCombatEntryFootprintCells(entry);
    for (let i = 0; i < width; i++) for (let j = 0; j < width; j++) {
      const u = x + i, v = y + j;
      if (solid.has(key(u,v)) || crossesWall(u - dx, v - dy, u, v) ||
          (i + 1 < width && crossesWall(u, v, u + 1, v)) ||
          (j + 1 < width && crossesWall(u, v, u, v + 1))) return true;
    }
    return false;
  }
  const queue = [{ x: start[0], y: start[1], cost: 0, priority: estimate(...start), previous: null }];
  const best = new Map([[key(...start), 0]]);
  while (queue.length && best.size <= 8192) {
    queue.sort((left, right) => right.priority - left.priority);
    const current = queue.pop();
    if (current.cost !== best.get(key(current.x, current.y))) continue;
    if (current.x === goalX && current.y === goalY) {
      const steps = [];
      for (let node = current; node.previous; node = node.previous) {
        steps.unshift({x: node.x, y: node.y, direction: node.direction, rise:node.rise, terrain:node.terrain});
      }
      return { steps, cost: current.cost };
    }
    for (const [direction, dx, dy] of [["n",0,-1],["w",-1,0],["e",1,0],["s",0,1]]) {
      const x = current.x + dx;
      const y = current.y + dy;
      const next = key(x,y);
      const surfaces = footprintOffsets.map(([ox,oy]) => grid.surfaces?.[[x+ox,y+oy].join(",")]);
      const deep = surfaces.some(type => type === "water" || type === "rapids");
      const hardTerrain = surfaces.some(type => type === "mud" || type === "shallows") || footprintOffsets.some(([ox, oy]) => difficult.has(key(x + ox, y + oy)));
      const level = (a,b) => Math.max(...footprintOffsets.map(([i,j]) => grid.elevations?.[[a+i,b+j].join(",")] || 0));
      const rise = level(x,y) - level(current.x,current.y);
      if (rise && safeArray(grid.climbs).some(edge => edge.kind === "rough" &&
        [edge.a,edge.b].every(([a,b]) => (a===x && b===y) || (a===current.x && b===current.y)))) continue;
      if (rise > 5 || ((stationary || dragged) && rise) || (rise <= -10 && (x !== goalX || y !== goalY))) continue;
      const baseCost = current.cost + size * (hardTerrain ? 2 : 1) + Math.max(0,rise);
      const native = deep && baseCost <= swimming;
      const cost = baseCost + (deep && !native ? size : 0);
      if (cost > (native ? swimming : walking)) continue;
      const priority = cost + estimate(x,y);
      if (!inside(x,y) || priority > range || cost >= (best.get(next) ?? Infinity)) continue;
      if (stationary) {
        const point = stationary.scene_state;
        const reach = 5 / size;
        const other = getCombatEntryFootprintCells(stationary);
        if (Math.max(point.x / size - x - side + 1, x - point.x / size - other + 1,
          point.y / size - y - side + 1, y - point.y / size - other + 1) > reach) continue;
      }
      if (bodies.some(body => blockedBody(body, x, y, dx, dy))) continue;
      best.set(next, cost);
      queue.push({x,y,cost,priority,direction,previous:current,rise,terrain:surfaces.filter(Boolean)});
    }
  }
  return null;
}

const checkModes = {normal:"Обычный бросок",advantage:"Преимущество",disadvantage:"Помеха"};
function renderAbilityChecks(state,gm,locked) {
  const request = state.ability_check;
  if (request) {
    const rows = Object.entries(request.results).map(([id,result]) => {
      const row = state.entries.find(e => e.entry_id === id);
      const label = escapeHtml(row?.name || "Участник выбыл");
      if (!result) return `<div><span>${label}</span>
        ${row && (!gm || row.entry_type === "enemy") ? `<button class="btn btn-primary" type="button" data-shared-command="check-roll" data-check-id="${escapeHtml(id)}" ${locked?"disabled":""}>Бросить к20</button>` : "<small>Ожидание</small>"}</div>`;
      return `<div><span>${label}</span><span>${result.rolls.length>1 ? "["+result.rolls.join(", ")+"] → " : ""}${result.natural} ${result.modifier>=0?"+":"−"} ${Math.abs(result.modifier)} = <b>${result.total}</b> · ${result.success?"Успех":"Провал"}${result.reroll ? " · переброс" : ""}</span></div>`;
    }).join("");
    return `<section class="shared-checks" aria-label="Проверка" aria-live="polite">
      <strong>${escapeHtml(request.label)} · Сл ${request.dc}</strong> · ${checkModes[request.mode]}
      ${rows}
      ${gm ? `<button class="btn" type="button" data-shared-command="check-close" ${locked?"disabled":""}>${Object.values(request.results).includes(null)?"Отменить запрос":"Закрыть проверку"}</button>` : ""}
    </section>`;
  }
  if (!gm || locked || !state.check_catalog) return "";
  const {stats,skills} = state.check_catalog;
  return `<details class="shared-checks"><summary>Запросить проверку</summary>
    <div><label>Навык<select data-check-skill><option value="">Без навыка</option>
      ${Object.entries(skills).map(([id,[label]])=>`<option value="${id}">${label}</option>`).join("")}</select></label>
    <label>Характеристика<select data-check-stat>${Object.entries(stats).map(([id,label])=>`<option value="${id}">${label}</option>`).join("")}</select></label>
    <label>Сложность<input type="number" min="1" max="50" value="15" required data-check-dc></label>
    <label>Бросок<select data-check-mode>${Object.entries(checkModes).map(([id,label])=>`<option value="${id}">${label}</option>`).join("")}</select></label></div>
    <div>${state.entries.filter(e=>e.hp_current>0).map(e=>`<label><input type="checkbox" data-check-target value="${escapeHtml(e.entry_id)}"> ${escapeHtml(e.name)}</label>`).join("")}</div>
    <button class="btn" type="button" data-shared-command="check-request">Запросить бросок</button>
    <small data-check-error role="status"></small>
  </details>`;
}

const sheetTitles = {
  stats:"Характеристики", skills:"Владение навыками", spells:"Заклинания", inventory:"Рюкзак и монеты",
  equipment:"Надетые вещи", features:"Черты и умения", story:"Биография", quests:"Цели из ЛСС", notes:"Личные заметки"
};

function describePartySection(key,value) {
  const statNames={str:"Сила",dex:"Ловкость",con:"Телосложение",int:"Интеллект",wis:"Мудрость",cha:"Харизма"};
  const coins={gp:"зм",sp:"см",cp:"мм",pp:"пм",ep:"эм"};
  switch(key) {
    case "stats": return value.map(s=>(statNames[s.key]||s.key)+" "+s.score).join(" · ");
    case "skills": return value.map(k=>SKILL_LABELS[k]||k).join(", ");
    case "inventory": return [...value.items,...Object.entries(value.coins).filter(([,n])=>n).map(([k,n])=>n+" "+(coins[k]||k))].join(", ");
    case "spells": return [...value.names,...Object.entries(value.slots).map(([k,s])=>"Круг "+k.replace("slots-","")+" · "+s.value+" яч.")].join(", ");
    case "story": return Object.values(value).filter(Boolean).join("\n");
    default: return Array.isArray(value)?value.join("\n"):value;
  }
}

async function openPartySheets(root,table) {
  const url="/gm/tables/"+encodeURIComponent(table.sharedCombatId)+"/sheets";
  const dialog=document.createElement("dialog");
  dialog.className="party-sheets";
  dialog.setAttribute("aria-labelledby","partySheetsTitle");
  dialog.innerHTML=`<header><h2 id="partySheetsTitle">Партия</h2><button class="btn" aria-label="Закрыть">✕</button></header>
    <div class="party-body">Загружаем листы…</div>`;
  root.append(dialog);
  dialog.querySelector("header button").onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  const data=await apiGet(url);
  if(!dialog.isConnected)return;
  const body=dialog.querySelector(".party-body");
  if(!data?.members?.length){
    body.textContent=data?"За столом пока нет выбранных героев.":"Не удалось получить листы. Откройте партию заново.";
    return;
  }
  const me=data.members.find(m=>m.access);
  const scopes=[["self","Только я"],["gm","Я и мастер"],["party","Вся партия"]];
  const others=data.members.filter(m=>m!==me);
  body.innerHTML=`${me?`<h3>${escapeHtml(me.name)} · мой лист</h3>
    ${data.heroes?.length>1 ? `<div class="party-select"><label>Герой за столом
      <select aria-label="Герой за столом" ${table.sharedCombat.active?"disabled":""}>${data.heroes.map(h=>`<option value="${h.id}" ${h.id===me.character_id?"selected":""}>${escapeHtml(h.name)} · ур. ${h.level}</option>`).join("")}</select></label>
      <button class="btn" type="button" disabled>${table.sharedCombat.active?"После боя":"Сменить"}</button></div>`:""}
    <p>Выберите, кому открыть разделы за этим столом. Мастер входит в партию. Эти настройки не скрывают имя и данные боя.</p>
    <form><div class="party-fields">${Object.entries(sheetTitles).map(([key,title])=>`
      <label>${title}<select name="${key}">${scopes.map(([v,label])=>`<option value="${v}" ${me.access[key]===v?"selected":""}>${label}</option>`).join("")}</select></label>`).join("")}</div>
      <footer><button type="button" class="btn">Закрыть все разделы</button><button type="submit" class="btn btn-primary">Сохранить доступ</button></footer>
      <div role="status"></div>
    </form>`:""}
    <h3>Листы за столом</h3>${others.length?others.map(m=>`<details><summary>${escapeHtml(m.name)}</summary>
      ${Object.entries(m.sections).map(([key,value])=>`<h4>${sheetTitles[key]}</h4><p>${escapeHtml(describePartySection(key,value)||"Нет записей")}</p>`).join("")||"<p>Герой не открыл вам разделы листа.</p>"}</details>`).join(""):"<p>Других героев пока нет.</p>"}`;
  if(!me)return;
  const form=body.querySelector("form"),status=form.querySelector("[role=status]");
  const mark=()=>{status.textContent="Есть несохранённые изменения";};
  const picker=body.querySelector(".party-select select");
  if(picker){
    const change=body.querySelector(".party-select button");
    picker.onchange=()=>{change.disabled=Number(picker.value)===me.character_id;};
    change.onclick=async()=>{
      if(!confirm("Сменить героя за этим столом? Доступ к разделам закроется. Несохранённые настройки будут сброшены."))return;
      picker.disabled=change.disabled=true;
      const result=await apiWrite(url.replace(/sheets$/,"members/")+me.id,{selected_character_id:Number(picker.value)},["PATCH"]);
      if(!result?.table){status.textContent="Не удалось сменить героя. Проверьте, не начался ли бой.";picker.disabled=change.disabled=false;return;}
      dialog.close();
      const updated=normalizeSharedTable(result.table);
      Object.assign(table,updated);
      renderMasterRoom();
      openPartySheets(root,table);
    };
  }
  form.onchange=mark;
  form.querySelector("button").onclick=()=>{for(const select of form.querySelectorAll("select"))select.value="self";mark();};
  form.onsubmit=async e=>{
    e.preventDefault();
    const access=Object.fromEntries(new FormData(form));
    for(const field of form.elements)field.disabled=true;
    const saved=await apiWrite(url+"/me",{character_id:me.character_id,access},["PATCH"]);
    for(const field of form.elements)field.disabled=false;
    status.scrollIntoView({block:"nearest"});
    status.textContent=saved?.status==="ok"?"Доступ сохранён для этого стола.":"Не удалось сохранить. Откройте партию заново.";
  };
}

const playerManeuvers = {
  dash: ["M3 5h8l6 7-6 7H3l6-7z M16 5l6 7-6 7", "Добавляет движение в размере текущей скорости. Затем выберите маршрут на карте."],
  hide: ["M2 12Q12 -1 22 12Q12 25 2 12 M4 21L20 3 M9 12a3 3 0 0 0 3 3", "Попытка спрятаться от противников."],
  search: ["M16 16l6 6 M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M6 10l4-3 4 3-4 3z", "Проверка Внимательности для поиска скрытых целей."],
  disengage: ["M11 5l-7 7 7 7 M4 12h16 M18 5h3v14h-3", "Позволяет отойти без провоцирования атак по возможности."],
  dodge: ["M12 2l9 4v5q0 7-9 11Q3 18 3 11V6z M8 12l3 3 5-6", "Уклонение от атак."],
};
function setupCombatBar(root, hero, gm = false, table = null) {
  const panel = root.querySelector(".shared-combat-actions");
  if (!panel || !hero) return;
  const hp = panel.querySelector(".shared-resource-grid dd");
  if (hp && hero.hp_max > 0) {
    const gauge = document.createElement("progress");
    gauge.max = hero.hp_max;
    gauge.value = Math.max(0, hero.hp_current);
    gauge.setAttribute("aria-label","Текущие хиты");
    hp.after(gauge);
  }
  const reaction = panel.querySelector("[data-reaction-stat]");
  const settings = panel.querySelector(".turn-tools .reaction-modes summary");
  if (!gm && reaction && settings) {
    settings.textContent = reaction.dataset.available === "true" ? "Реакция · доступна" : "Реакция · недоступна";
    settings.dataset.available = reaction.dataset.available;
    reaction.remove();
  }
  const move = panel.querySelector(".shared-combat-move");
  if (!move && gm) return;
  const guide = panel.querySelector(".turn-guide dl");
  const explain = (label, text) => {
    if (!guide) return;
    const term = document.createElement("dt");
    const definition = document.createElement("dd");
    term.textContent = label;
    definition.textContent = text;
    guide.append(term, definition);
  };
  if (move?.querySelector('[data-shared-command="n"]')) {
    explain("Движение", "Стрелка сразу делает один шаг. Для маршрута выберите клетку на карте, проверьте расход в футах и нажмите её повторно.");
  }
  const hint = document.createElement("output");
  hint.className = "maneuver-hint";
  hint.hidden = true;
  (move || panel.querySelector(".turn-guide") || panel.lastElementChild)?.after(hint);
  for (const button of move?.querySelectorAll("button[data-shared-command]") || []) {
    const command = button.dataset.sharedCommand;
    const spec = playerManeuvers[command.replace(/^bonus-/, "")];
    if (!spec) continue;
    const label = button.textContent.trim();
    const description = label + ". " + (button.title || spec[1]);
    button.classList.add("player-maneuver");
    button.setAttribute("aria-label",description);
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${spec[0]}"/></svg>${escapeHtml(label.split(" ·")[0])}${command.startsWith("bonus-") ? " ◆" : ""}`;
    if (!gm) {
      const cost = document.createElement("small");
      cost.textContent = command.startsWith("bonus-") ? "Бонусное" : "Действие";
      const text = document.createElement("span");
      text.textContent = label.split(" ·")[0];
      text.append(cost);
      button.replaceChildren(button.querySelector("svg"),text);
      explain(label, button.title || spec[1]);
    }
    button.removeAttribute("title");
    const show = () => { hint.textContent = description; hint.hidden = false; };
    const hide = () => { hint.hidden = true; };
    button.onmouseenter = button.onfocus = show;
    button.onmouseleave = button.onblur = hide;
  }
  if (gm) return;
  const restore = move && setupPlayerChoices(panel, root, move, hint, table, hero, explain);
  explain("Бонусное действие", "Подходит только для способностей с пометкой «Бонусное». Оно не заменяет обычное действие.");
  explain("Реакция", "Может сработать и в чужой ход. В разделе «Реакции» выберите автоматическое применение или запрос подтверждения.");
  if (panel.querySelector(".shared-combat-end-turn")) explain("Завершить ход", "Передаёт ход следующему участнику. Неиспользованное движение и действия не переносятся.");
  return restore;
}

function setupPlayerChoices(panel, root, move, hint, table, hero, explain) {
  const turn = hero.turn_resources;
  const dock = document.createElement("div");
  dock.className = "turn-dock";
  dock.innerHTML = `<div class="turn-categories" role="group" aria-label="Выбор действий"></div>
    <div class="turn-choices"></div>`;
  move.after(dock);
  const nav = dock.firstElementChild, body = dock.lastElementChild;
  const groups = new Map();
  function add(key, element) {
    if (!element) return;
    if (!groups.has(key)) {
      const row = document.createElement("div");
      row.className = "turn-group";
      groups.set(key,row);
      body.append(row);
    }
    groups.get(key).append(element);
  }
  for (const btn of move.querySelectorAll(":scope > button[data-shared-command]")) {
    add(btn.dataset.sharedCommand.startsWith("bonus-") ? "bonus_action" : "action",btn);
  }
  const attack = panel.querySelector("[data-shared-command=basic-attack]");
  if (attack) {
    const section = document.createElement("details");
    section.innerHTML = "<summary>⚔ Атака оружием</summary>";
    section.append(attack.closest("div[aria-label]"));
    add("action",section);
    explain("Атака оружием","Выберите оружие и цель. Проверьте дальность на карте перед ударом.");
  }
  for (const [command,key] of [["stabilize","action"],["move-mark","bonus_action"],["approach","bonus_action"]]) {
    add(key,panel.querySelector(`[data-shared-command="${command}"]`)?.parentElement);
  }
  for (const feature of table.sharedCombat.class_action_options || []) {
    const btn = Array.from(panel.querySelectorAll("[data-feature-id]")).find(el=>el.dataset.featureId === feature.id);
    if (!btn) continue;
    const key = feature.cost || "class";
    if (feature.allocation) {
      add(key,btn.closest("details"));
      continue;
    }
    const fields = {lay_on_hands:"[data-shared-heal-target],[data-shared-heal-points]",
      vow_of_enmity:"[data-shared-vow-target]",flurry_of_blows:"[data-shared-flurry-target],[data-shared-open-hand]"}[feature.id];
    if (fields) for (const field of panel.querySelectorAll(fields)) add(key,field.closest("label"));
    add(key,btn);
  }
  const empty = panel.querySelector('[aria-label="Классовые способности"]');
  if (empty && !empty.children.length) empty.remove();
  if (turn.action_available && !hero.condition_keys?.includes("turned")) {
    for (const [name,text] of [["Помощь","Скажите мастеру, кому и с какой проверкой или атакой помогаете."],
      ["Импровизация","Опишите мастеру цель и способ. Например, опрокинуть шкаф, чтобы перекрыть проход."]]) {
      const note = document.createElement("details");
      note.innerHTML = `<summary>${name} <small>с мастером</small></summary><p>${text} Действие учитывает мастер вручную.</p>`;
      add("action",note);
    }
  }
  const pack = root.querySelector("[data-player-pack]");
  if (pack) {
    add("items",pack);
    explain("Предметы","Откройте рюкзак и проверьте стоимость взаимодействия.");
  }
  const picker = panel.querySelector("[data-shared-spell-index]");
  const magic = picker?.closest("div[aria-label]");
  const spells = table.sharedCombat.spell_options || [];
  const matches = (spell,key) => key === "cantrip" ? !spell.level : key === "spell" ? spell.level > 0 : spell.cost === key;
  const book = document.createElement("div");
  if (magic) {
    book.className = "turn-book";
    book.setAttribute("role","group");
    book.setAttribute("aria-label","Выбор магии");
    picker.closest("label").hidden = true;
    body.append(book,magic);
    explain("Магия","Заговоры не требуют ячейки. Для заклинания выберите круг, затем цель или область.");
  }
  body.append(hint);
  add("movement",move.querySelector(".shared-combat-directions"));
  if (!move.children.length) move.hidden = true;
  const choices = [["movement","Движение"],["action","Действие"],["bonus_action","Бонус"],["cantrip","Заговоры"],["spell","Заклинания"],["items","Предметы"],["class","Умения"]];
  const buttons = new Map();
  const status = document.createElement("small");
  status.className = "turn-cost";
  body.prepend(status);
  function show(key) {
    if (table.playerChoice?.key !== key) {
      const cancel = root.querySelector("[data-shared-area-cancel]");
      if (cancel && !cancel.closest("[data-shared-area-controls]").hidden) cancel.click();
    }
    table.playerChoice = {entry:hero.entry_id,key};
    for (const [k,btn] of buttons) btn.setAttribute("aria-pressed",String(k===key));
    for (const [k,row] of groups) row.hidden = k !== key;
    status.textContent = {movement:"На карте нажмите клетку дважды. Стрелка сразу делает один шаг.",action:"",bonus_action:"",
      cantrip:"Без ячейки · стоимость указана у заговора",spell:"Выберите заклинание и ячейку",items:"Взаимодействие с предметами",class:"Умения класса"}[key];
    status.hidden = !status.textContent;
    if (!magic) return;
    const allowed = spells.filter(spell=>matches(spell,key));
    book.hidden = magic.hidden = !allowed.length;
    if (!allowed.length) return;
    const ids = new Set(allowed.map(spell=>String(spell.index)));
    const options = Array.from(picker.options);
    for (const opt of options) opt.hidden = !ids.has(opt.value);
    const next = options.find(opt=>!opt.hidden && !opt.disabled && opt.selected) ||
      options.find(opt=>!opt.hidden && !opt.disabled) || options.find(opt=>!opt.hidden);
    book.replaceChildren();
    for (const spell of allowed) {
      const opt = options.find(o=>o.value===String(spell.index));
      if (!opt) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.disabled = opt.disabled;
      btn.textContent = spell.name;
      btn.setAttribute("aria-pressed",String(opt === next && !opt.disabled));
      const info = document.createElement("small");
      const cost = spell.cost === "bonus_action" ? "Бонусное" : "Действие";
      const rank = spell.level ? "Круг " + spell.level : "Заговор";
      info.textContent = [rank,cost,spell.range_ft+" фт.",opt.disabled ? (spell.level && !spell.slots?.length ? "Нет ячеек" : "Недоступно") : ""].filter(Boolean).join(" · ");
      btn.append(info);
      btn.addEventListener("click",()=>{
        picker.value = opt.value;
        picker.dispatchEvent(new Event("change"));
        for (const other of book.children) other.setAttribute("aria-pressed",String(other === btn));
      });
      book.append(btn);
    }
    magic.hidden = !next || next.disabled;
    if (next && picker.value !== next.value) {
      picker.value = next.value;
      picker.dispatchEvent(new Event("change"));
    }
  }
  for (const [key,label] of choices) {
    const has = groups.has(key) || (magic && spells.some(s=>matches(s,key)));
    if (!has && !["action","bonus_action"].includes(key)) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = !has;
    button.innerHTML = turnIcon(key === "items" ? "object_interaction" : key) + `<span>${escapeHtml(label)}</span>`;
    button.dataset.turnCategory = key;
    if (key === "movement" || key === "action" || key === "bonus_action") {
      const cost = document.createElement("small");
      cost.textContent = key === "movement" ? `${turn.movement_remaining ?? 0} фт.` :
        !turn[key+"_available"] ? "Потрачено" : has ? "Доступно" : "Нет приёмов";
      button.append(cost);
    } else if (!has) {
      const reason = document.createElement("small");
      reason.textContent = turn[key+"_available"] ? "Нет приёмов" : "Потрачено";
      button.append(reason);
    }
    button.addEventListener("click",()=>show(key));
    nav.append(button);
    buttons.set(key,button);
  }
  const saved = table.playerChoice?.entry === hero.entry_id && table.playerChoice.key;
  const first = Array.from(buttons).find(([,btn])=>!btn.disabled)?.[0];
  const initial = buttons.has(saved) && !buttons.get(saved).disabled ? saved :
    buttons.get("action") && !buttons.get("action").disabled && turn.action_available ? "action" : first;
  if (initial) show(initial);
  else body.hidden = true;
  return () => { if (initial) show(initial); };
}

function setupScenePalette(terrain, light, binding, help, table) {
  const panel = terrain.closest(".shared-light-tools");
  const bar = document.createElement("div");
  bar.className = "scene-categories";
  bar.setAttribute("role","group");
  bar.setAttribute("aria-label","Слой карты");
  const buttons = new Map();
  const options = Array.from(terrain.children);
  const groups = options.filter(el=>el.tagName==="OPTGROUP");
  const heights = options.filter(el=>el.tagName==="OPTION" && el.value);
  const placeholder = terrain.options[0];
  const hints = {
    Расстановка:"Выберите участника и нажмите на клетку. Остальных расставит сервер.",
    Объекты:"Выберите предмет в списке или нажмите на объект на карте для настройки.",
    Преграды:"Отметьте два конца на границах клеток. Стены идут по горизонтали или вертикали.",
    Свет:"Выберите источник и место. Радиусы указаны в футах для яркого и тусклого света.",
    Высота:"Выберите отметку в футах и нажмите на клетку. Ноль возвращает её на уровень земли.",
    Торговцы:"Найдите НПС по имени, выберите его и отметьте клетку. Повторное размещение переносит торговца.",
    Лестницы:"Укажите две соседние клетки разной высоты. При клетке 5 фт. подъём на 10 фт. по лестнице стоит 10 фт., без неё — 20 фт. Сложная местность увеличивает расход.",
    Поверхность:"Выберите покрытие, затем клетку. Высота клетки задаётся отдельно.",
    Ловушки:"Выберите руну и клетку. Для ловушки внутри сундука откройте «Сундуки».",
    Двери:"Выберите дверь и две соседние клетки по обе стороны проёма.",
    Сундуки:"Задайте замок, добычу и при необходимости руну. Затем выберите клетку.",
    Зоны:"Задайте размер и длительность. Нажмите на центральную клетку зоны."
  };
  const mobile = document.createElement("select");
  mobile.className = "scene-layer-choice";
  mobile.setAttribute("aria-label","Слой карты");
  mobile.addEventListener("change",()=>choose(mobile.value));
  function choose(name) {
    mobile.value = name;
    table.editorCategory = name;

    for (const [k,b] of buttons) b.setAttribute("aria-pressed",String(name===k));
    terrain.replaceChildren(placeholder);
    if (name==="Высота") terrain.append(...heights);
    else if (name!=="Свет") terrain.append(groups.find(group=>group.label===name));
    terrain.value="";
    terrain.dispatchEvent(new Event("change"));
    light.parentElement.hidden = binding.parentElement.hidden = name!=="Свет";
    panel.querySelector("[data-ambient-choice]").parentElement.hidden = name!=="Свет";
    terrain.parentElement.hidden = name==="Свет";
    panel.querySelector("[data-find-merchant]").parentElement.hidden = name!=="Торговцы";
    help.textContent = hints[name] || "Выберите инструмент и клетку.";
    if (bar.scrollWidth > bar.clientWidth) bar.scrollLeft = buttons.get(name).offsetLeft - bar.offsetLeft - 8;
  }
  for (const name of ["Свет","Высота",...groups.map(group=>group.label)]) {
    const button = document.createElement("button");
    button.type="button";
    button.textContent=name;
    button.addEventListener("click",()=>choose(name));
    const symbols = {Объекты:"▦",Расстановка:"♟",Свет:"☀",Высота:"↕",Преграды:"▥",Зоны:"◎",Сундуки:"▣",Двери:"◫",Ловушки:"⚠",Поверхность:"≈",Лестницы:"⇅",Торговцы:"⚖"};
    button.dataset.symbol = symbols[name] || "◇";
    button.title = hints[name] || name;
    mobile.add(new Option(button.dataset.symbol+"  "+name,name));
    bar.append(button);
    buttons.set(name,button);
  }
  panel.prepend(bar,mobile);
  choose(buttons.has(table.editorCategory) ? table.editorCategory : "Свет");
}

// Рендер общего стола по серверной проекции: интерфейс отправляет команды и получает подтверждённое состояние.
function renderSharedCombat(root, table) {
  const state = table.sharedCombat;
  const active = state.entries[state.turn_index];
  const pending = state.movement_reaction;
  const smite = state.smite_choice;
  const defense = state.defense_choice;
  const canManage = Boolean(table.sharedCanManage);
  const ownMember = getCurrentMember(table);
  const canControlTurn = canManage || (ownMember && String(active?.membership_id) === String(ownMember.id));
  const surprised = safeArray(active?.condition_keys).includes("surprised");
  const canMove = state.active && !pending && !smite && !defense && active?.scene_state && active.hp_current > 0 && canControlTurn && !surprised;
  const preparing = !state.active && canManage && !!state.scene_grid?.opportunity_attacks;
  if (preparing && table.fitScene == null) table.fitScene = true;
  const surpriseCandidates = !state.active && canManage ? [
    ...safeArray(table.members).filter((member) => member.role_in_table !== "gm" && member.status === "active")
      .map((member) => ({ entry_id: `member:${member.id}`, name: member.selected_character_name || member.nickname || member.name })),
    ...state.entries.filter((entry) => entry.entry_type === "enemy"),
  ] : [];
  const conditions = safeArray(active?.condition_keys);
  const prone = conditions.includes("prone");
  const standCost = (active?.turn_resources?.effective_speed ?? active?.turn_resources?.movement_total ?? 0) / 2;
  const cannotStand = standCost <= 0 || standCost > (active?.turn_resources?.movement_remaining ?? 0) ||
    conditions.some((key) => ["grappled", "restrained", "unconscious", "paralyzed", "stunned", "petrified", "incapacitated", "dead", "slowed", "hasted"].includes(key));
  const travelGrid = {...state.scene_grid, difficult_cells:[...safeArray(state.scene_grid?.difficult_cells), ...safeArray(state.spell_terrain)], solidCells:[...safeArray(state.chests).map(c=>c.cell),...solidTiles(state.scene_grid?.objects)]};
  const mapCombat = {
    ...state,
    scene: normalizeCombatScene(state.scene_grid, table),
    entries: preparing ? [] : state.entries.filter((entry) => entry.scene_state),
  };
  mapCombat.turn_index = mapCombat.entries.findIndex((entry) => entry.entry_id === active?.entry_id);
  const attackTargets = state.entries.filter((entry) => entry.scene_state && entry.entry_id !== active?.entry_id &&
    (entry.hp_current !== 0 || (entry.entry_type === "member" && !["dead", "killed", "defeated"].includes(entry.status))))
    .sort((a, b) => Number(a.entry_type === active?.entry_type) - Number(b.entry_type === active?.entry_type));
  const approachTargets = active?.bonus_approach ? attackTargets.filter((entry) => entry.entry_type !== active.entry_type && !entry.down && !entry.scene_state.hidden) : [];
  const approachRemaining = active?.turn_resources?.approach_remaining || 0;
  const maneuverNames = { grapple: "Захват", shove_prone: "Сбить с ног", shove_push: "Оттолкнуть" };
  const attackOptions = [
    ...safeArray(state.attack_options),
    ...safeArray(state.maneuver_options).map((id) => ({ index: id, name: maneuverNames[id], reach: 5 })),
  ];
  const attackResult = state.last_shared_attack;
  const spells = safeArray(state.spell_options);
  const classActions = safeArray(state.class_action_options);
  const firstSpell = spells.find((spell) => spell.available && (!spell.level || spell.slots?.length));
  const ownEntry = canManage ? active : state.entries.find((entry) => ownMember && String(entry.membership_id) === String(ownMember.id));
  const grappleControls = safeArray(state.grapple_controls);
  const controlledIds = new Set(safeArray(state.entries).filter((entry) => canManage || entry.entry_id === ownEntry?.entry_id)
    .map((entry) => entry.entry_id));
  const managedGrapples = grappleControls.filter((grapple) => controlledIds.has(grapple.holder_id));
  const escapeGrapples = grappleControls.filter((grapple) => canActNow && grapple.target_id === active?.entry_id);
  const layOnHands = classActions.find((feature) => feature.id === "lay_on_hands");
  const allocationFeature = classActions.find((feature) => feature.allocation);
  const savedAllocation = table.sharedHealingAllocation;
  const allocationValues = savedAllocation && allocationFeature && savedAllocation.actorId === active?.entry_id && savedAllocation.featureId === allocationFeature.id
    ? savedAllocation.amounts : {};
  const vow = classActions.find((feature) => feature.id === "vow_of_enmity");
  const flurry = classActions.find((feature) => feature.id === "flurry_of_blows");
  const featureChoices = feature => attackTargets.slice().sort((a,b) =>
    Number(Boolean(actionHint(a,feature)?.blocked)) - Number(Boolean(actionHint(b,feature)?.blocked)))
    .map(entry => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}</option>`).join("");
  const flurryTargets = flurry?.available ? featureChoices(flurry) : "";
  const vowTargets = vow ? featureChoices(vow) : "";
  const aidTargets = state.entries.filter((entry) => entry.scene_state && active?.scene_state &&
    entry.entry_id !== active.entry_id && entry.entry_type === active.entry_type &&
    (entry.dying || (entry.hp_current === 0 && !["stable", "dead", "killed", "defeated"].includes(entry.status))) &&
    ["x", "y", "z"].every((axis) => Math.abs((entry.scene_state[axis] || 0) - (active.scene_state[axis] || 0)) <= 5));
  const healingTargets = layOnHands ? renderSharedSpellTargets(state.entries, active, "heal") : "";
  const spellTargets = renderSharedSpellTargets(state.entries, active, firstSpell?.mode, firstSpell?.effect_allies_only, firstSpell?.self_only, firstSpell?.allow_downed, firstSpell?.eligible_target_ids);
  const visibleBuffs = safeArray(ownEntry?.buffs).filter((effect) => effect.mechanic === "ac_bonus" || effect.item_use);
  let inspected = canManage ? state.entries.find((entry) => entry.entry_id === table.sharedInspectedEntryId) || active : null;
  const mapEntries = new Map(mapCombat.entries.map((entry) => [entry.entry_id, entry]));
  if (!mapEntries.has(table.sharedMapTargetId)) table.sharedMapTargetId = null;
  const spellTargetPlan = table.sharedSpellTargetPlan;
  if (spellTargetPlan) {
    spellTargetPlan.ids = spellTargetPlan.projectiles
      ? spellTargetPlan.ids.map((id) => mapEntries.has(id) ? id : "")
      : spellTargetPlan.ids.filter((id) => mapEntries.has(id));
    if (spellTargetPlan.actorId !== active?.entry_id) table.sharedSpellTargetPlan = null;
  }
  const turned = safeArray(active?.debuffs).some((effect) => effect.mechanic === "turned");
  const canActNow = canMove && !conditions.some((key) => ["incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"].includes(key));
  const lastEvents = canManage ? safeArray(state.log).filter((event) => event.text && !["turn", "round"].includes(event.type)).slice(-8).reverse() : [];
  const openPanels = table.sharedOpenPanels || (table.sharedOpenPanels = {});
  if (table.preparingScene !== preparing) {
    table.preparingScene = preparing;
    openPanels.terrain = preparing;
  }
  const gmPanel = (key) => openPanels[key] ? "open" : "";
  const canEndTurn = canControlTurn && state.active && !pending && !smite && !defense;
  const directionButtons = [
    ["n", "Север", "↑"], ["w", "Запад", "←"], ["e", "Восток", "→"], ["s", "Юг", "↓"],
  ].map(([value, name, arrow]) => `<button class="btn" type="button" data-shared-command="${value}"
    aria-label="${name}" title="${name}">${arrow}</button>`).join("");
  const endTurnButton = `<button class="btn btn-primary shared-combat-end-turn" type="button" data-shared-command="turn">Завершить ход</button>`;
  const mapWidth = Math.max(1, safeNumber(mapCombat.scene.width, 120));
  const mapHeight = Math.max(1, safeNumber(mapCombat.scene.height, 80));
  const cellSize = Math.max(1, safeNumber(mapCombat.scene.grid_size_ft, 5));
  const mapPosition = active?.scene_state;
  const dragLink = managedGrapples.find(g => g.holder_id === active?.entry_id);
  const held = dragLink && mapCombat.entries.find(e => e.entry_id === dragLink.target_id && e.scene_state);
  const dragged = dragLink?.drag ? held : null;
  const stationary = dragged ? null : held;
  const jumpDistance = Math.min(active?.turn_resources?.jump_range || 0, active?.turn_resources?.movement_remaining || 0);
  const canJump = !dragLink && canActNow && state.scene_grid?.movement_rules === "basic_grid" && mapPosition &&
    !conditions.includes("prone") && jumpDistance >= cellSize;
  const blockingMovement = ["prone", "grappled", "restrained", "slowed", "hasted", "difficult_terrain"];
  const sharedSteps = canActNow && state.scene_grid?.movement_rules === "basic_grid" && mapPosition &&
    !conditions.some((key) => blockingMovement.includes(key)) && Math.max(active.turn_resources?.movement_remaining || 0,active.turn_resources?.swim_remaining || 0) >= cellSize ?
    [["n", "север", 0, -1], ["w", "запад", -1, 0], ["e", "восток", 1, 0], ["s", "юг", 0, 1]]
      .map(([direction, label, dx, dy]) => ({ direction, label, x: mapPosition.x + dx * cellSize, y: mapPosition.y + dy * cellSize }))
      .filter(({x,y}) => findSharedMapRoute(travelGrid, mapCombat.entries, active,
        [x / cellSize, y / cellSize], dragged, stationary)?.steps.length === 1) : [];
  const reactor = canManage && pending ? state.entries.find(e=>e.entry_id===pending.owner_entry_id) : null;
  const mover = canManage && pending ? state.entries.find(e=>e.entry_id===pending.mover_entry_id) : null;
  const opportunity = pending && !defense && !smite ? `
    <section class="opportunity-choice" aria-label="Атака по возможности">
      <div role="status">
        <small>Шаг приостановлен</small>
        <strong>${reactor && mover ? escapeHtml(reactor.name)+" → "+escapeHtml(mover.name) : "Атака по возможности"}</strong>
        <span>${pending.can_decide ? escapeHtml(pending.attack_name)+" · атака по возможности за реакцию" : "Ожидаем решения о реакции"}</span>
      </div>
      <div class="master-runtime-actions-row">
        ${pending.can_decide ? `<button class="btn btn-primary" type="button" data-shared-command="attack">⚔ Атаковать</button>
          <button class="btn" type="button" title="Сохранить реакцию и пропустить эту атаку" data-shared-command="skip">Пропустить атаку</button>` : ""}
        ${pending.can_cancel ? `<button class="btn" type="button" data-shared-command="cancel">Отменить шаг</button>` : ""}
      </div>
    </section>` : "";
  const dashboardHeader = state.active ? `
    <div class="shared-initiative-heading"><strong>Раунд ${state.round}</strong>
      <span>${active ? `Ходит ${escapeHtml(active.name)}` : "Ход невидимого участника"}</span>
      <button class="btn shared-combat-section-link" type="button" data-shared-section-link="actions">К действиям</button>
    </div>
    ${renderSharedInitiative(state.entries, { canManage, activeId: active?.entry_id, ownId: canManage ? null : ownEntry?.entry_id, inspectedId: inspected?.entry_id })}
    ${opportunity}
    ${canManage ? '<div data-inspection-slot></div>' : ""}
  ` : "";
  function renderReactionModes(entry) {
    if (!entry?.reaction_options?.length) return "";
    const id = "reactions-" + entry.entry_id;
    return `<details class="reaction-modes" data-shared-disclosure="${escapeHtml(id)}" ${gmPanel(id)}>
      <summary>Реакции</summary>
      ${entry.reaction_options.map(r => `<label>${escapeHtml(r.name)}
        <select data-reaction-owner="${escapeHtml(entry.entry_id)}" data-reaction-key="${escapeHtml(r.key)}" ${pending || defense || smite ? "disabled" : ""}>
          ${Object.entries({auto:"Авто",ask:"Спросить",off:"Отключить"}).map(([mode,label]) =>
            `<option value="${mode}" ${mode === r.mode ? "selected" : ""}>${label}</option>`).join("")}
        </select></label>`).join("")}
      <small>До начала вашего следующего хода доступна одна реакция. В режиме «Авто» заклинание расходует младшую подходящую ячейку.</small>
    </details>`;
  }

  function inspectionCard(entry) {
    if (!entry || !table.sharedInspectedEntryId) return "";
    const effects = new Set(safeArray(entry.condition_keys).map(key => {
      const term = findRule(key);
      return term ? ruleLabel(term[2], escapeHtml, key) : escapeHtml(key);
    }));
    for (const effect of [...safeArray(entry.buffs), ...safeArray(entry.debuffs)]) {
      if (effect.name) effects.add(escapeHtml(effect.name));
    }
    const weapons = safeArray(entry.attacks).map(a=>a?.name).filter(Boolean);
    const metric = (label,value) => `<div><dt>${ruleLabel(label,escapeHtml)}</dt><dd>${escapeHtml(String(value ?? "—"))}</dd></div>`;
    return `<section class="shared-gm-inspector" aria-label="Осмотр участника" data-shared-inspector>
      <header>${renderAvatar(entry.portrait_url,entry.name,"inspect-avatar")}
        <div><small>${entry === active ? "Сейчас ходит" : "Осмотр"}</small><strong>${escapeHtml(entry.name)}</strong></div>
        <button type="button" class="btn" aria-label="Закрыть осмотр" data-inspect-close>×</button>
      </header>
      <dl>${metric("Хиты",`${entry.hp_current}/${entry.hp_max}${entry.temp_hp ? " +"+entry.temp_hp : ""}`)}
        ${metric("КД",entry.ac)}${metric("Инициатива",entry.initiative)}${metric("Скорость",entry.speed_ft == null ? "—" : entry.speed_ft+" фт.")}</dl>
      ${effects.size ? `<div class="inspect-effects">${[...effects].join(" · ")}</div>` : ""}
      ${renderReactionModes(entry)}
      ${weapons.length ? `<span class="inspect-weapons">⚔ ${escapeHtml(weapons.join(" · "))}</span>` : ""}
      <button type="button" class="btn" data-inspect-target hidden>◎ Выбрать целью${state.attack_limit > 1 ? " первой атаки" : ""}</button>
    ${entry.entry_type === "member" && !pending && !defense && !smite ? `
      <button type="button" class="btn" data-equipment-check>Сверить с ЛСС</button>
      <div class="shared-equipment-review" data-equipment-review hidden>
        <span role="status"></span>
        <button type="button" class="btn btn-primary" data-equipment-apply hidden>Применить</button>
        <button type="button" class="btn" data-equipment-cancel>Закрыть</button>
      </div>` : ""}
  </section>`;
  }
  const previousField = root.querySelector(".player-field");
  const previousView = previousField && {x:previousField.scrollLeft,y:previousField.scrollTop};
  root.innerHTML = `<div class="master-runtime-shell shared-combat" data-master-shared-combat data-shared-role="${canManage ? "gm" : "player"}">
    <section class="master-runtime-panel shared-combat-header${preparing ? " preparing-header" : ""}">
      <div class="master-runtime-panel-head">
        <span>${escapeHtml(table.title)}</span>
        <button class="btn" type="button" data-party-sheets>Партия</button>
        <button class="btn" type="button" data-shared-command="lobby">К столам</button>
      </div>
      ${state.active ? renderAbilityChecks(state,canManage,Boolean(pending || smite || defense)) : ""}
      ${state.active ? dashboardHeader : `<p>Код приглашения <strong data-shared-invite>${escapeHtml(table.token)}</strong>
        · Участников за столом: ${escapeHtml(String(state.members_count))}</p>
        ${canManage ? `<div class="master-runtime-actions-row">
          ${state.entries.some((entry) => safeArray(entry.class_resources ?? entry.class_actions).some((row) => row.reset_on === "short_rest" && row.remaining < row.total)) ? `<button class="btn" type="button" data-shared-command="class-rest">Короткий отдых · восстановить запасы</button>` : ""}
          ${state.entries.some((entry) => safeArray(entry.class_resources ?? entry.class_actions).some((row) => row.reset_on === "long_rest" && row.remaining < row.total)) ? `<button class="btn" type="button" data-shared-command="class-long-rest">Долгий отдых · восстановить запасы</button>` : ""}
          <button class="btn btn-primary" type="button" data-shared-command="start" ${state.members_count > 1 ? "" : "disabled"}>Начать бой</button>
          <details class="battle-prep" data-shared-disclosure="preflight" ${gmPanel("preflight")}>
          <summary>Подготовка боя · противники, инициатива</summary>
          <div class="master-runtime-actions-row">
          <label>Противник <input data-shared-enemy-name maxlength="120" placeholder="Имя"></label>
          <button class="btn" type="button" data-shared-command="add-enemy">Добавить противника</button>
          <button class="btn" type="button" data-shared-command="add-bestiary">Из бестиария по имени</button>
        </div>
        ${surpriseCandidates.length ? `<details>
          <summary>Внезапность</summary>
          <label><input type="checkbox" data-auto-surprise checked> Застать врасплох, если все противники невидимы и не выдали себя</label>
          <small>Отключи, если участники уже знают об угрозе. Дополнительно отметь застигнутых врасплох вручную.</small>
          ${surpriseCandidates.map((entry) => `<label class="master-runtime-actions-row"><input type="checkbox" data-shared-surprised value="${escapeHtml(entry.entry_id)}"> ${escapeHtml(entry.name)}</label>`).join("")}
        </details>` : ""}
        <label><input type="checkbox" data-shared-roll-initiative checked> Бросить инициативу</label>
        <p>Базовый противник: 10 ХП, КД 12, рукопашная атака +3 (1к6+1).</p>
        ${state.entries.filter((entry) => entry.entry_type === "enemy").map((entry) => `<span>${escapeHtml(entry.name)}</span>`).join(" ")}
          </details>
        </div>
        ${state.map_image ? "<strong>Своя карта</strong>" : state.scene_grid?.backdrop === "river-fort" ? "<strong>Переправа · 160 × 80 фт.</strong>" : `
          <div class="fort-choice"><img src="/static/images/river-fort.png" alt="Два моста между лагерями">
          <span><button type="button" class="btn" data-prepare-fort>Открыть Переправу · 160 × 80 фт.</button>
          <small>Для пустой карты. Два моста, река и руины. Старт у каменного моста.</small></span></div>`}
        ${state.members_count <= 1 ? "<p>Пригласи игрока по коду, чтобы начать бой.</p>" : ""}` : "<p>Мастер готовит бой.</p>"}`}
    </section>
    ${state.active || preparing ? `<div class="shared-combat-layout${preparing ? " scene-preparation" : ""}">
      <section class="master-runtime-panel shared-combat-map" aria-label="Карта боя" data-shared-section="map" tabindex="-1"
        style="--shared-map-ratio: ${mapWidth / mapHeight}; --shared-cell-x: ${cellSize / mapWidth * 100}%; --shared-cell-y: ${cellSize / mapHeight * 100}%">
        ${canManage ? `<div class="gm-scene-tools">
          ${preparing ? `<details class="backdrop-box" data-shared-disclosure="image" ${gmPanel("image")}>
            <summary>Фон карты</summary>
            <fieldset data-backdrop-form>
              <small>Загрузите карту без секретных пометок. В бою игроки получат изображение целиком.</small>
              <input aria-label="Изображение карты" type="file" accept="image/png,image/jpeg,image/webp">
              <label>Ширина пустого поля в клетках<input type="number" min="4" max="100" step="1" placeholder="Оставить текущую сетку"></label>
              <img alt="Предпросмотр фона" hidden><output role="status"></output>
              <button type="button" class="btn" data-apply-image disabled>Применить фон</button>
              ${state.map_image ? '<button type="button" class="btn" data-remove-image>Снять фон</button>' : ""}
            </fieldset></details>` : ""}
          <button type="button" class="btn" data-gm-scale>${table.fitScene ? (preparing ? "Увеличить" : "К участнику") : "Вся карта"}</button>` : ""}
        ${canManage && !preparing && lastEvents.length ? `
          <details class="shared-gm-log" data-shared-disclosure="log" data-shared-combat-log ${gmPanel("log")}>
            <summary><strong>Журнал боя</strong><span>${escapeHtml(lastEvents[0].text)}</span></summary>
            <ol>${lastEvents.map((event) => `<li>${escapeHtml(event.text)}</li>`).join("")}</ol>
          </details>` : ""}
        ${canManage && !pending && !smite && !defense ? `
          <details data-shared-disclosure="terrain" ${gmPanel("terrain")}><summary>Редактор карты</summary>
          <div class="shared-light-tools">
            <label>Освещение сцены <select data-ambient-choice>
              ${["bright","dim","darkness","magical_darkness"].map(key=>`<option value="${key}" ${(state.scene_grid.ambient_light||"bright")===key?"selected":""}>${escapeHtml(sharedLightNames[key] || key)}</option>`).join("")}
            </select></label>
            <label>Источник <select data-light-tool>
              <option value="">Обычный режим</option>
              <option value="5,10">Свеча · 5 / 10 фт.</option>
              <option value="20,40">Факел · 20 / 40 фт.</option>
              <option value="30,60">Фонарь · 30 / 60 фт.</option>
              <option value="remove">Убрать источник</option>
            </select></label>
            <label>Куда <select data-light-binding>
              <option value="cell">На клетку</option>
              <option value="carrier">На персонажа</option>
            </select></label>
            <label hidden>Имя торговца<input type="search" data-find-merchant placeholder="Поиск по каталогу" maxlength="120"></label>
            <label>Инструмент <select data-height-tool>
              <option value="">Не менять</option>
              ${preparing && surpriseCandidates.length ? `<optgroup label="Расстановка">
                ${surpriseCandidates.map((entry,i)=>`<option value="spawn-${i}">${escapeHtml(entry.name)} · ${escapeHtml(state.scene_grid.starts?.[entry.entry_id]?.join(", ") || "авто")}</option>`).join("")}
                <option value="spawn-clear">Вернуть клетку в авторасстановку</option>
              </optgroup>` : ""}
              <optgroup label="Торговцы"><option value="merchant-remove">Снять торговца с карты</option></optgroup>
              ${objectOptions(state.scene_grid?.objects)}
              <optgroup label="Преграды">
                <option value="wall-solid">Стена · закрывает обзор и проход</option>
                <option value="wall-open">Ограда · закрывает проход</option>
                <option value="wall-screen">Ширма · закрывает обзор</option>
                <option value="wall-remove">Убрать преграду</option>
              </optgroup>
              <optgroup label="Зоны"><option value="zone-fire">Огонь · 1d6</option><option value="zone-gas">Ядовитое облако · 1d4</option><option value="zone-spring">Лечение · 1d4</option><option value="zone-remove">Убрать зону</option></optgroup>
              <optgroup label="Сундуки"><option value="chest">Сундук</option><option value="chest-locked">Запертый сундук</option><option value="chest-remove">Убрать пустой сундук</option></optgroup>
              <optgroup label="Двери">
                <option value="door-closed">Закрытая дверь</option>
                <option value="door-locked">Запертая дверь · Сл 15</option>
                <option value="door-open">Открытая дверь</option>
                <option value="door-clear">Убрать дверь</option>
              </optgroup>
              <optgroup label="Ловушки">
                <option value="rune-fire">Руна огня · 2d6</option>
                <option value="rune-cold">Руна холода · 2d6</option>
                <option value="rune-clear">Убрать руну</option>
              </optgroup>
              <optgroup label="Поверхность">
                ${Object.entries(surfaceTypes).map(([id,[name]])=>`<option value="${id}">${name}</option>`).join("")}
                <option value="dry">Убрать поверхность</option>
              </optgroup>
              <optgroup label="Лестницы"><option value="ladder">Лестница</option>
              <option value="rough">Сложное лазание · Сл 15</option>
              <option value="clear">Убрать переход</option></optgroup>
              ${[20,15,10,5,0,-5,-10,-15,-20].map(z => `<option value="${z}">${z>0?"+":""}${z} фт.</option>`).join("")}
            </select></label>
            ${objectForm}
            <div data-zone-form hidden>
              <select data-zone-radius aria-label="Размер зоны"><option value="0">1×1</option><option value="1" selected>3×3</option><option value="2">5×5</option></select>
              <label>Раундов <input type="number" min="1" max="100" value="3" data-zone-rounds style="width:5em"></label>
            </div>
            <div data-chest-form hidden>
              ${itemEffectSelect(state,"chest")} <input data-loot maxlength="100" placeholder="Добыча (можно оставить пустым)" aria-label="Добыча">
              <input data-loot-count type="number" min="1" max="99999" value="1" style="width:5em" aria-label="Количество добычи">
              <select data-loot-rune aria-label="Руна"><option value="">Без ловушки</option><option value="fire">Руна огня</option><option value="cold">Руна холода</option></select>
            </div>
            <label data-key-choice hidden>Ключ из ЛСС
              <select data-key-item style="max-width:min(240px,70vw)">
                <option value="">Без ключа</option>
                ${safeArray(state.door_keys).map((item,i)=>`<option value="${i}">${escapeHtml(item.label)}</option>`).join("")}
              </select>
            </label>
            <small data-light-help role="status">Источников · ${safeArray(state.scene_grid?.lights).length}</small>
          </div></details>` : ""}
        ${canManage && !preparing && state.periodic_rules ? `<details data-periodic data-shared-disclosure="effects" ${gmPanel("effects")}><summary>Эффекты</summary>
          <div class="master-runtime-actions-row">
            <select data-periodic-target aria-label="Цель эффекта" style="max-width:65vw">${state.entries.map((e,i)=>`<option value="${i}" ${e.entry_id===active?.entry_id?"selected":""}>${i+1} · ${escapeHtml(e.name)}</option>`).join("")}</select>
            <select data-periodic-rule aria-label="Эффект">${Object.entries(state.periodic_rules).map(([id,e])=>`<option value="${id}">${escapeHtml(e.name)} · ${e.dice}${e.ability==="dex"?" · Ловкость":e.ability?" · Телосложение":""}</option>`).join("")}</select>
            <select data-periodic-phase aria-label="Когда"><option value="start">Начало хода</option><option value="end">Конец хода</option></select>
            <label>Срабатываний <input data-periodic-ticks type="number" min="1" max="100" value="3" style="width:5em"></label>
            <label>Сл после урона <input data-periodic-dc type="number" min="1" max="30" placeholder="Нет" style="width:5em"></label>
            <button type="button" class="btn" data-shared-command="periodic">Применить</button>
          </div>
          ${state.entries.map((e,i)=>[...safeArray(e.buffs),...safeArray(e.debuffs)].filter(b=>b.mechanic==="periodic").map(b=>`<div class="master-runtime-actions-row">${escapeHtml(e.name)} · ${escapeHtml(b.name)} · ${b.phase==="start"?"начало":"конец"} · осталось ${b.remaining_rounds}<button type="button" class="btn" data-shared-command="periodic" data-remove-rule="${b.rule}" data-target-index="${i}">Снять</button></div>`).join("")).join("")}
        </details>`:""}
        ${canManage && !preparing && state.entries.some(e=>e.entry_type==="enemy") ? `<details data-shared-disclosure="loot" ${gmPanel("loot")}><summary>Добыча</summary>
          <div class="master-runtime-actions-row">
            <select data-loot-enemy aria-label="Противник" style="max-width:65vw">${state.entries.map((e,i)=>e.entry_type==="enemy"?`<option value="${i}">${i+1} · ${escapeHtml(e.name)}</option>`:"").join("")}</select>
            ${itemEffectSelect(state,"enemy")} <input data-enemy-item maxlength="100" placeholder="Предмет" aria-label="Добыча противника">
            <input type="number" min="1" max="99999" value="1" data-enemy-count aria-label="Количество" style="width:5em">
            <button type="button" class="btn" data-shared-command="loot-assign">Добавить добычу</button>
          </div>
          ${state.entries.map((e,i)=>safeArray(state.loot_list?.[e.entry_id]).length?`<p>${i+1} · ${escapeHtml(e.name)} — ${state.loot_list[e.entry_id].map(t=>escapeHtml(t.name)+" ×"+Number(t.quantity)).join(", ")}</p>`:"").join("")}
        </details>`:""}
        ${state.pack?.grant?.length ? `<details data-shared-disclosure="grant" ${gmPanel("grant")}><summary>Выдать предмет</summary>
          <div class="master-runtime-actions-row">
            <select aria-label="Получатель" data-pack-grant>${state.pack.grant.map((t,i)=>`<option value="${i}">${escapeHtml(t.name)}</option>`).join("")}</select>
            <input data-pack-count type="number" min="1" max="99999" value="1" aria-label="Количество" style="width:5em">
            ${itemEffectSelect(state,"grant")} <input data-pack-name maxlength="100" placeholder="Название предмета" aria-label="Название предмета">
            <button type="button" class="btn" data-shared-command="grant-item">Выдать</button>
          </div></details>` : ""}
        ${canManage ? "</div>" : ""}
        ${canActNow && !turned ? safeArray(state.loot_options).map((enemy,i)=>{
          const res=active.turn_resources;
          const cost=res.object_interaction_available?"взаимодействие":"действие";
          const button=(label,pile="")=>`<button type="button" class="btn" data-shared-command="loot-use" data-enemy-index="${i}" data-pile="${pile}" ${!res.object_interaction_available&&!res.action_available?"disabled":""}>${label} · ${cost}</button>`;
          return `<div class="master-runtime-actions-row" data-body-loot>
            <strong>${escapeHtml(enemy.name)} · ${enemy.cell.join(",")}</strong>
            ${!enemy.items?button("Осмотреть"):!enemy.items.length?"Ничего нет":`<label>Количество <input type="number" min="1" max="99999" placeholder="Все" data-body-count style="width:6em"></label>
            ${enemy.items.map(t=>button("Взять · "+escapeHtml(t.name)+" ×"+Number(t.quantity),t.id)).join("")}`}
          </div>`;
        }).join(""):""}
        ${canActNow && !turned && state.pack?.uses?.length ? `<details><summary>Расходуемые предметы · ${state.pack.uses.length}</summary>
          ${state.pack.uses.map((item,i)=>`<div class="master-runtime-actions-row" data-use-row>
            <strong>${escapeHtml(item.name)} ×${item.quantity}</strong> ${escapeHtml(item.label)}${item.rounds?" · "+item.rounds+" р.":""}
            ${item.targets.length?`<select aria-label="Кого лечить" data-use-target>${item.targets.map((t,j)=>`<option value="${j}">${t.id===active.entry_id?"На себя":escapeHtml(t.name)}</option>`).join("")}</select>
            <button type="button" class="btn" data-shared-command="use-item" data-use-index="${i}" ${active.turn_resources.action_available?"":"disabled"}>${active.turn_resources.action_available?"Применить · действие":"Действие потрачено"}</button>`:"<small>Нет подходящих целей рядом</small>"}
          </div>`).join("")}</details>`:""}
        ${canActNow && !turned && (state.pack?.items?.length || state.pickup_ids?.length) ? `<details data-player-pack><summary>Рюкзак и земля · ${active.turn_resources.object_interaction_available?"взаимодействие":active.turn_resources.action_available?"действие":"нет действий"}</summary>
          <fieldset style="border:0;padding:4px;min-width:0" ${active.turn_resources.object_interaction_available||active.turn_resources.action_available?"":"disabled"}>
          <label>Количество <input type="number" min="1" max="99999" placeholder="Все" data-pack-amount style="width:6em"></label>
          ${state.pack.items?.length ? `<div class="master-runtime-actions-row">
            <select style="max-width:min(240px,70vw)" aria-label="В рюкзаке" data-pack-item>${state.pack.items.map((t,i)=>`<option value="${i}">${escapeHtml(t.name)}</option>`).join("")}</select>
            <button type="button" class="btn" data-shared-command="drop-item">Положить у ног</button>
            ${state.pack.targets?.length ? `<select aria-label="Кому передать" data-pack-target>${state.pack.targets.map((t,i)=>`<option value="${i}">${escapeHtml(t.name)}</option>`).join("")}</select>
            <button type="button" class="btn" data-shared-command="pass-item">Передать</button>` : ""}
          </div>` : ""}
          ${safeArray(state.ground_items).filter(t=>state.pickup_ids?.includes(t.id)).map(t=>`<button class="btn" type="button" data-shared-command="pickup-item" data-pile="${t.id}">Подобрать · ${escapeHtml(t.name)} ×${t.quantity} · ${t.x/state.scene_grid.grid_size_ft},${t.y/state.scene_grid.grid_size_ft}</button>`).join("")}
          </fieldset></details>` : ""}
        ${canActNow && !turned && mapPosition ? `
          <div class="shared-risk-bar">
            <button type="button" class="btn" aria-pressed="false" data-risk-toggle>Риск обнаружения</button>
            <small data-risk-status role="status"></small>
          </div>` : ""}
        ${canManage ? `<div class="gm-field${table.fitScene ? " fit" : ""}" tabindex="0" aria-label="Поле боя" style="--field-min:${Math.ceil(mapWidth/cellSize)*32}px">` : `<small class="player-scale">Клетка ${cellSize} фт. · ${escapeHtml(sharedLightNames[state.scene_grid?.ambient_light || "bright"] || "Свет")}</small><div class="player-field" data-table="${escapeHtml(String(table.id))}" tabindex="0" aria-label="Карта с прокруткой" style="--field-min:${Math.ceil(mapWidth/cellSize)*32}px">` }
        ${renderCombatSceneMap(mapCombat, { compact: true, canManage, vision: null, sharedFootprints: true, sharedVision: state.vision, sharedSteps })}
        </div>
        ${state.zones?.length?`<details><summary>Зоны на карте · ${state.zones.length}</summary>
          <small>При входе или в начале хода · один раз за ход для каждой цели</small>
          ${state.zones.map(z=>`<p>${zoneStyle[z.kind][0]} · ${zoneStyle[z.kind][2]} · ${z.remaining} р.${z.center?" · центр "+z.center.join(","):""}</p>`).join("")}</details>`:""}
        ${safeArray(state.chests).map((c,i)=>{
          if (!canManage && !c.near && !c.rune) return "";
          const act = canActNow && !turned && c.near;
          const res = active?.turn_resources || {};
          const btn = (method,label,check=false,pile="")=>{
            const action = check || !res.object_interaction_available;
            return act ? `<button type="button" class="btn" data-shared-command="chest" data-box="${i}" data-method="${method}" data-pile="${pile}" ${action&&!res.action_available?"disabled":""}>${label} · ${action?"действие":"взаимодействие"}</button>` : "";
          };
          const open = c.state==="open", locked = c.state==="locked";
          return `<details data-container="${i}" ${act?"open":""}><summary>Сундук · ${c.cell.join(",")} · ${open?"открыт":locked?"заперт":"закрыт"}${c.rune?" · руна "+(c.rune==="fire"?"огня":"холода"):""}</summary>
            <div class="master-runtime-actions-row">
              ${c.disarm?btn("disarm","Снять руну",true):""}
              ${c.key?btn("key","Открыть ключом"):""}
              ${c.tools!==undefined?btn("tools","Вскрыть инструментами",true):""}
              ${btn("default",locked?"Выломать":open?"Закрыть":"Открыть",locked)}
              ${act&&open?`<label>Количество <input type="number" min="1" max="99999" placeholder="Все" data-box-count style="width:6em"></label>`:""}
              ${safeArray(c.items).map(item=>{
                const name=escapeHtml(item.name)+" ×"+Number(item.quantity);
                return act&&open?btn("pickup","Взять · "+name,false,item.id):`<small>${name}</small>`;
              }).join("")}
              ${c.items?.length===0?"Пусто":""}
              ${act&&open&&state.pack?.items?.length?`<select data-box-item aria-label="Из рюкзака" style="max-width:65vw">${state.pack.items.map((t,j)=>`<option value="${j}">${escapeHtml(t.name)}</option>`).join("")}</select>${btn("drop","Положить")}`:""}
            </div></details>`;
        }).join("")}
        ${canActNow && !turned ? safeArray(state.door_options).map(({a,b,state:status,key,tools},index)=>{
          const control = (method,label,check=false)=>{
            const action = check || !active.turn_resources.object_interaction_available;
            return `<button type="button" class="btn" data-shared-command="door" data-method="${method}" data-door-index="${index}" ${action&&!active.turn_resources.action_available?"disabled":""}>${label} · ${action?"действие":"взаимодействие"}</button>`;
          };
          return `<div class="master-runtime-actions-row"><small>Дверь · ${a.join(",")} ↔ ${b.join(",")}</small>
            ${key ? control("key","Открыть ключом") : ""}
            ${tools!==undefined ? control("tools",`Вскрыть · Ловкость +${tools} за владение`,true) : ""}
            ${control("default",status==="locked"?"Выломать · Сила":status==="open"?"Закрыть":"Открыть",status==="locked")}</div>`;
        }).join("") : ""}
        ${safeArray(state.trap_events).map(event=>`<div role="status" data-rune-result>${escapeHtml(event.text)}</div>`).join("")}
        ${canActNow ? safeArray(state.disarm_options).map(cell=>`<button type="button" class="btn" data-shared-command="disarm" data-cell="${cell}" ${active.turn_resources.action_available ? "" : "disabled"}>
          Обезвредить · ${state.scene_grid.traps[cell].kind === "cold" ? "холод" : "огонь"} (${cell}) · действие</button>`).join("") : ""}
        ${canActNow && !turned && !conditions.includes("prone") && state.climb_choices?.length ? `
          <div class="master-runtime-actions-row" data-climb-options>
            ${state.climb_choices.map(({direction,ladder,rise,cost,dc}) => `
              <button type="button" class="btn" data-shared-command="climb" data-climb-dir="${direction}"
                ${cost > active.turn_resources.movement_remaining ? "disabled" : ""}>
                ${({n:"Север",s:"Юг",e:"Восток",w:"Запад"})[direction]} · ${ladder ? "Лестница" : rise>0 ? "Подъём" : "Спуск"}
                ${rise>0?"+":""}${rise} фт. · расход ${cost} фт.${dc ? " · Атлетика Сл "+dc : ""}
              </button>`).join("")}
          </div>` : ""}
        ${sharedSteps.length || canJump ? `
          ${sharedSteps.length ? '<p class="shared-map-move-hint">Выбери клетку. Повтори нажатие или нажми «Пройти маршрут».</p>' : ""}
          ${canJump ? `<button type="button" class="btn" data-shared-jump-mode aria-pressed="false">Прыжок · до ${jumpDistance} фт.</button>` : ""}
          <div class="shared-route-controls" data-shared-route-controls hidden>
            <span data-shared-route-summary role="status"></span>
            <button type="button" class="btn" data-shared-command="follow-route">Пройти маршрут</button>
            <button type="button" class="btn" data-shared-command="clear-route">Убрать</button>
          </div>` : ""}
        ${canActNow && (classActions.some((feature) => feature.area) || spells.some((spell) => spell.ground_square_ft || spell.area)) ? `
          <div class="shared-route-controls" data-shared-area-controls hidden>
            <span data-shared-area-status role="status"></span>
            <button type="button" class="btn" data-shared-command="class-action" data-shared-area-confirm disabled>Применить область</button>
            <button type="button" class="btn" data-shared-area-cancel>Отмена</button>
          </div>` : ""}
        <div class="shared-map-selection" role="status" data-shared-map-selection hidden></div><output class="shared-shot-info" data-map-shot hidden></output>
      </section>
      ${state.active ? `<aside class="shared-combat-sidebar">
        <section class="master-runtime-panel shared-combat-actions" data-shared-section="actions" tabindex="-1" aria-label="${canManage ? "Управление ходом" : "Мой персонаж"}">
          <div class="shared-combat-actor"><div>
            <small>${canManage ? (active?.entry_type === "enemy" ? "Ход противника" : "Ход игрока") : "Мой персонаж"}</small>
            <strong>${escapeHtml(ownEntry?.name || "Ход другого участника")}</strong>
            ${!canManage && state.active ? `<span class="turn-cue">${pending || defense || smite ? "Ожидается решение" : canControlTurn ? "Ваш ход" : "Ход · " + escapeHtml(active?.name || "Другой участник")}</span>` : ""}
          </div>
          <div class="shared-combat-actor-controls">
            ${!canManage && ownEntry ? renderAvatar(ownEntry.portrait_url, ownEntry.name, "shared-actor-portrait") : ""}
            ${canEndTurn ? endTurnButton : canManage && ownEntry ? renderAvatar(ownEntry.portrait_url, ownEntry.name, "shared-actor-portrait") : ""}
          </div></div>
          <button class="btn shared-combat-section-link" type="button" data-shared-section-link="map">К карте</button>
          ${renderSharedResources(ownEntry, !canActNow)}
          ${!canManage && ownEntry ? `<div class="turn-tools">${renderReactionModes(ownEntry)}<details class="turn-guide" data-shared-disclosure="help" ${gmPanel("help")}>
            <summary>Как играть</summary><dl></dl>
          </details></div>` : ""}
          ${dragLink && canActNow ? `<small>${dragged ? "Цель движется вместе с вами" : "Цель стоит на месте. Оставайтесь в пределах 5 фт."}</small>
            <button type="button" class="btn" data-shared-command="grapple-mode"
              data-grapple-target="${escapeHtml(dragLink.target_id)}" data-grapple-holder="${escapeHtml(dragLink.holder_id)}">
              ${dragged ? "Оставить цель на месте" : "Тащить с собой"}</button>` : ""}
          ${managedGrapples.map((grapple) => `<button class="btn" type="button" data-shared-command="grapple-release"
            data-grapple-target="${escapeHtml(grapple.target_id)}" data-grapple-holder="${escapeHtml(grapple.holder_id)}">Отпустить · ${escapeHtml(grapple.target_name)}</button>`).join("")}
          ${active?.turn_resources?.action_available ? escapeGrapples.map((grapple) => `
            <div class="master-runtime-actions-row">
              <strong>Вырваться · ${escapeHtml(grapple.holder_name)}</strong>
              <button class="btn" type="button" data-shared-command="grapple-escape" data-grapple-skill="athletics"
                data-grapple-target="${escapeHtml(grapple.holder_id)}">Атлетика · действие</button>
              <button class="btn" type="button" data-shared-command="grapple-escape" data-grapple-skill="acrobatics"
                data-grapple-target="${escapeHtml(grapple.holder_id)}">Акробатика · действие</button>
            </div>`).join("") : ""}


          ${surprised && canControlTurn ? '<p role="status">Застигнут врасплох · заверши ход</p>' :

            canControlTurn && ownEntry?.hp_current > 0 && !canActNow && !pending && !smite && !defense ? '<p role="status">Действия недоступны из-за состояния персонажа</p>' : ""}
      ${canActNow ? `<div class="master-runtime-actions-row shared-combat-move" aria-label="Шаг по сетке">
        ${canManage ? '<strong>Шаг по карте</strong>' : ""}
        <div class="shared-combat-directions">
          ${prone ? `<button class="btn" type="button" data-shared-command="stand" ${cannotStand ? "disabled" : ""}>Встать · ${standCost} фт.</button>` : directionButtons}
        </div>
        ${canManage ? `<details class="shared-gm-maneuvers" data-shared-disclosure="maneuvers" ${gmPanel("maneuvers")}><summary>Манёвры</summary>
          <div class="master-runtime-actions-row">` : ""}
        ${active.turn_resources?.action_available && safeArray(active.debuffs).some((effect) => effect.escape_check)
          ? '<button class="btn" type="button" data-shared-command="escape">Освободиться · действие</button>' : ""}
        ${active.turn_resources?.action_available ? '<button class="btn" type="button" data-shared-command="dash">Рывок · действие</button>' : ""}
        ${turned ? '<span role="status">Изгнание · двигайся от источника</span>' : ""}
        ${turned && active.turn_resources?.action_available ? '<button class="btn" type="button" data-shared-command="dodge">Уклонение · если путь закрыт</button>' : ""}
        ${!turned && active.turn_resources?.action_available ? '<button class="btn" type="button" data-shared-command="hide">Скрытность · действие</button>' : ""}
        ${!turned && active.turn_resources?.action_available ? '<button class="btn" type="button" data-shared-command="search" title="Внимательность против Скрытности. Отметка на карте не даёт прямой видимости.">Поиск · действие</button>' : ""}
        ${!turned && active.bonus_hide && active.turn_resources?.bonus_action_available ? '<button class="btn" type="button" data-shared-command="bonus-hide">Скрытность · бонусное действие</button>' : ""}
        ${turned ? "" : conditions.includes("disengaged") ? '<span role="status">Отход до конца хода</span>' : `
          ${active.turn_resources?.action_available ? '<button class="btn" type="button" data-shared-command="disengage">Отход · действие</button>' : ""}
          ${active.bonus_disengage && active.turn_resources?.bonus_action_available ? '<button class="btn" type="button" data-shared-command="bonus-disengage">Отход · бонусное действие</button>' : ""}
        `}
        ${canManage ? "</div></details>" : ""}
      </div>` : ""}
      ${canActNow && !turned && !prone && active.bonus_approach ? `<div class="master-runtime-actions-row" aria-label="Бонусное сближение">
        ${approachRemaining > 0 ? `
          <span>Сближение · ${approachRemaining} фт.</span>
          ${[["n", "Север"], ["w", "Запад"], ["e", "Восток"], ["s", "Юг"]].map(([value, label]) =>
            `<button class="btn" type="button" data-shared-command="approach-${value}">${label}</button>`).join("")}
        ` : active.turn_resources?.bonus_action_available && approachTargets.length ? `
          <label>Цель сближения <select data-shared-approach-target>
            ${approachTargets.map((entry) => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}</option>`).join("")}
          </select></label>
          <button class="btn" type="button" data-shared-command="approach">Сближение · бонусное действие</button>
        ` : ""}
      </div>` : ""}
      ${canActNow && !turned && active.turn_resources?.action_available && attackOptions.length && attackTargets.length ? `
        <div aria-label="Атака оружием">
          ${renderSharedAttackRows(attackOptions, attackTargets, state.attack_limit || 1)}
          <button class="btn btn-primary" type="button" data-shared-command="basic-attack">⚔ ${state.attack_limit > 1 ? "Выполнить серию" : "Атаковать"}</button>
        </div>` : ""}
      ${canActNow && !turned && classActions.length ? `<div class="master-runtime-actions-row" aria-label="Классовые способности">
        ${layOnHands ? `<label>Союзник <select data-shared-heal-target>${healingTargets}</select></label>
          <label>ХП <input data-shared-heal-points type="number" min="1" max="${layOnHands.remaining}" value="1"></label>` : ""}
        ${vow && vowTargets ? `<label>Цель Обета вражды <select data-shared-vow-target>${vowTargets}</select></label>` : ""}
        ${flurryTargets ? [1, 2].map((number) =>
          `<label>Удар ${number} <select data-shared-flurry-target>${flurryTargets}</select></label>
           ${flurry.open_hand ? `<label>Техника ${number} <select data-shared-open-hand>
             <option value="">Без техники</option><option value="prone">Сбить с ног</option>
             <option value="push:5">Толчок 5 фт.</option><option value="push:10">Толчок 10 фт.</option>
             <option value="push:15">Толчок 15 фт.</option><option value="no_reactions">Запретить реакции</option>
           </select></label>` : ""}`).join("") : ""}
        ${classActions.filter((feature) => !feature.allocation).map((feature) => `<button class="btn" type="button"
          ${feature.area ? "data-shared-area-start" : 'data-shared-command="class-action"'} data-feature-id="${escapeHtml(feature.id)}"
          ${feature.available && (!feature.targeted || ({ vow_of_enmity: vowTargets, flurry_of_blows: flurryTargets, lay_on_hands: healingTargets }[feature.id])) ? "" : "disabled"}>${escapeHtml(feature.name)} · ${feature.remaining}/${feature.total}</button>`).join("")}
      </div>` : ""}
      ${canActNow && !turned && allocationFeature ? `
        <details data-shared-disclosure="healing-allocation" data-shared-healing-allocation ${gmPanel("healing-allocation")}>
          <summary>${escapeHtml(allocationFeature.name)} · ${allocationFeature.remaining}/${allocationFeature.total}</summary>
          ${allocationFeature.allocation.targets.length ? `
            <div class="master-runtime-actions-row">
              ${allocationFeature.allocation.targets.map(({id, name, max_amount}) => `
                <label>${escapeHtml(name)}<input type="number" step="1" min="0"
                  max="${max_amount ?? allocationFeature.allocation.budget}"
                  value="${escapeHtml(String(allocationValues[id] || ""))}" placeholder="0"
                  data-shared-healing-amount="${escapeHtml(id)}" aria-label="ХП · ${escapeHtml(name)}"></label>`).join("")}
              <span role="status" data-shared-healing-budget></span>
              <button type="button" class="btn" data-shared-command="class-action" data-shared-healing-submit
                data-feature-id="${escapeHtml(allocationFeature.id)}" disabled>Распределить лечение</button>
            </div>` : '<p>Нет доступных целей для лечения.</p>'}
        </details>` : ""}
      ${canActNow && !turned && spells.length ? `
        <div class="master-runtime-actions-row" aria-label="Заклинания">
          <label>Заклинание <select data-shared-spell-index>
            ${spells.map(({index,name,level,range_ft,remaining,mode,available,cost,target_limit,effect_allies_only,self_only,allow_downed,eligible_target_ids,ground_square_ft,area,slots}) => `
              <option value="${index}" data-spell-mode="${mode}" data-effect-allies-only="${effect_allies_only !== false}" data-spell-ground="${ground_square_ft || area?.length_ft || 0}" data-spell-self-only="${Boolean(self_only)}" data-spell-allow-downed="${Boolean(allow_downed)}" data-spell-eligible="${escapeHtml(JSON.stringify(eligible_target_ids ?? null))}" data-target-limit="${target_limit}" ${!available || (level && !slots?.length) ? "disabled" : ""}>${escapeHtml(name)} · ${range_ft} фт. · ${cost === "bonus_action" ? "бонусное действие" : "действие"} · ${level ? `круг ${level}${slots?.length?"":" · нет ячеек"}` : "заговор"}</option>
            `).join("")}
          </select></label>
          <label data-slot-label hidden>Ячейка <select data-cast-slot style="max-width:min(310px,70vw)"></select></label>
          <label><span data-shared-spell-target-label>${firstSpell?.target_limit > 1 ? `Цели · до ${firstSpell.target_limit}` : "Цель"}</span>
            <select data-shared-spell-target ${firstSpell?.target_limit > 1 ? 'multiple size="4"' : ""}>
            ${spellTargets}
          </select></label>
          <div class="master-runtime-actions-row" data-shared-projectiles hidden></div>
          <output class="shared-shot-info" data-cast-info hidden></output>
          <button type="button" class="btn" data-shared-ground-mode hidden>Выбрать область</button>
          <button class="btn btn-primary" type="button" data-shared-command="cast" ${firstSpell && spellTargets && firstSpell.target_limit <= 1 ? "" : "disabled"}>Сотворить</button>
        </div>` : ""}
      ${canActNow && !turned && active.turn_resources?.action_available && aidTargets.length ? `
        <div class="master-runtime-actions-row">
          <label>Умирающий союзник <select data-shared-first-aid-target>
            ${aidTargets.map((entry) => `<option value="${escapeHtml(entry.entry_id)}">${escapeHtml(entry.name)}</option>`).join("")}
          </select></label>
          <button class="btn" type="button" data-shared-command="stabilize">Первая помощь · действие</button>
        </div>` : ""}
      ${canActNow && !turned && state.can_move_mark && renderSharedSpellTargets(state.entries, active, "mark") ? `
        <div class="master-runtime-actions-row">
          <label>Новая цель метки <select data-shared-move-mark>${renderSharedSpellTargets(state.entries, active, "mark")}</select></label>
          <button class="btn" type="button" data-shared-command="move-mark">Перенести метку · бонусное действие</button>
        </div>` : ""}
      ${ownEntry && (ownEntry.hp_current === 0 || ownEntry.last_death_roll === 20) ? `
        <p data-shared-death-save role="status">${ownEntry.status === "dead" ? "Погиб" : ownEntry.status === "stable" ? "Стабилен · 0 ХП" :
          ownEntry.hp_current > 0 ? "Спасбросок от смерти · 20 · восстановлен 1 ХП" :
          `0 ХП · Успехи ${ownEntry.death_successes}/3 · Провалы ${ownEntry.death_failures}/3`}
          ${ownEntry.last_death_roll != null && ownEntry.hp_current === 0 ? ` · Последний бросок: ${ownEntry.last_death_roll}` : ""}</p>` : ""}
      ${ownEntry?.concentration ? `<p data-shared-concentration>Концентрация · ${escapeHtml(ownEntry.concentration.name)}</p>` : ""}
      ${[...safeArray(ownEntry?.buffs), ...safeArray(ownEntry?.debuffs)]
        .filter((effect) => effect.mechanic === "attack_save_bonus")
        .map((effect) => `<p>${escapeHtml(effect.name)} · ${effect.sign === -1 ? "−" : "+"}1к${effect.die} к атакам и спасброскам</p>`).join("")}
      ${safeArray(ownEntry?.buffs).some((effect) => effect.mechanic === "dodge") ? '<p>Уклонение · до начала следующего хода</p>' : ""}
      ${[...safeArray(ownEntry?.buffs),...safeArray(ownEntry?.debuffs)].filter(b=>b.mechanic==="periodic").map(b=>`<p data-periodic-active>${escapeHtml(b.name)} · ${b.dice} · ${b.phase==="start"?"начало":"конец"} хода · осталось ${b.remaining_rounds}${b.save_dc?" · Сл "+b.save_dc:""}</p>`).join("")}
      ${visibleBuffs.map((effect) => `<p data-shared-timed-effect>${escapeHtml(effect.name)}${effect.item_use?"":" · +"+escapeHtml(String(effect.amount))+" КД"} · ${escapeHtml(String(effect.remaining_rounds))} р.</p>`).join("")}
      ${defense ? defense.waiting ? '<p role="status">Ожидается защитная реакция.</p>' : `
        <div class="master-runtime-actions-row" role="status" data-shared-defense>
          ${defense.slots?.length ? `<label>Ячейка реакции <select data-defense-slot>${defense.slots.map(slot=>`<option value="${slot.level}">${slot.level} круг · осталось ${slot.remaining}</option>`).join("")}</select></label>`:""}
          ${defense.kind === "counter" ? `
          <span>${escapeHtml(defense.target_name)} · ${defense.answering ? "противник применяет Контрзаклинание" : "противник творит заклинание"}</span>
          <button type="button" class="btn" data-shared-command="defend">Контрзаклинание · реакция</button>
          <button type="button" class="btn" data-shared-command="no-defense">Пропустить</button>` : defense.kind === "maneuver_contest" ? `
          <span>${escapeHtml(defense.name)} · ${escapeHtml(defense.target_name)}</span>
          <button class="btn" type="button" data-shared-command="contest-athletics">Атлетика</button>
          <button class="btn" type="button" data-shared-command="contest-acrobatics">Акробатика</button>` : defense.kind === "projectile_return" ? `
          <span>Снаряд пойман</span>
          <label>Цель <select data-shared-projectile-return-target>
            ${safeArray(defense.targets).map((target) => `<option value="${escapeHtml(target.id)}">${escapeHtml(target.name)} · ${target.distance} фт.</option>`).join("")}
          </select></label>
          <button class="btn" type="button" data-shared-command="return-projectile">Бросить · 1 Ки</button>
          <button class="btn" type="button" data-shared-command="no-defense">Пропустить</button>` : defense.kind === "attack_reduction" ? `
          <span>${canManage ? `Дальнобойное попадание по цели «${escapeHtml(defense.target_name)}»` : "По тебе попали дальнобойным оружием"}</span>
          <button class="btn" type="button" data-shared-command="defend">${escapeHtml(defense.name)} · реакция</button>
          <button class="btn" type="button" data-shared-command="no-defense">Принять удар</button>` : defense.kind === "damage_reaction" ? `
          <span>${canManage ? `Ответная реакция · ${escapeHtml(defense.target_name)}` : "Ответить на полученный урон?"}</span>
          <button class="btn" type="button" data-shared-command="defend">${escapeHtml(defense.name)} · реакция, заряд</button>
          <button class="btn" type="button" data-shared-command="no-defense">Пропустить</button>` : `
          <span>${defense.incoming_spell ? escapeHtml(defense.incoming_spell) :
            canManage ? `Попадание по цели «${escapeHtml(defense.target_name)}»` : "По тебе попали"}
            ${defense.incoming_spell ? ` · ${escapeHtml(defense.name)} блокирует снаряды по этой цели` : ""}
            · +${defense.ac_bonus} КД до начала следующего хода</span>
          <button class="btn" type="button" data-shared-command="defend">${escapeHtml(defense.name)} · реакция</button>
          <button class="btn" type="button" data-shared-command="no-defense">Принять удар</button>`}
        </div>` : ""}
      ${smite ? smite.waiting ? '<p role="status">Ожидается решение по попаданию.</p>' : `
        <div class="master-runtime-actions-row" role="status">
          <span>${escapeHtml(smite.name)} · ${smite.critical ? "Критическое попадание" : "Попадание"} · ${smite.total}</span>
          <label>Ячейка <select data-shared-smite-slot>
            ${smite.slots.map(({level,remaining}) => `<option value="${level}">Круг ${level} · осталось ${remaining}</option>`).join("")}
          </select></label>
          <button class="btn" type="button" data-shared-command="smite">Божественная кара</button>
          <button class="btn" type="button" data-shared-command="no-smite">Без кары</button>
        </div>` : ""}
      ${!smite && !defense && attackResult ? `<div data-shared-attack-result role="status">
        ${safeArray(attackResult.strikes || [attackResult]).map((attack) => `<p>${renderSharedAttackResult(attack)}${Number.isInteger(attack.slot_remaining) ? ` · осталось ячеек этого круга: ${attack.slot_remaining}` : ""}</p>`).join("")}
      </div>` : ""}
    </section>
    ${canManage && !pending && !smite && !defense ? `<details class="master-runtime-panel shared-gm-settings" data-shared-vision-settings
      data-shared-disclosure="settings" ${gmPanel("settings")}>
      <summary>Настройки боя</summary>
      <div class="master-runtime-actions-row">
        <label>Радиус, фт. <input data-shared-vision-radius type="number" min="5" max="300" value="${state.scene_grid?.vision_radius_ft || 30}"></label>
        <label>Свет <select data-shared-ambient-light>
          ${[["bright", "Яркий свет"], ["dim", "Тусклый свет"], ["darkness", "Темнота"], ["magical_darkness", "Магическая тьма"]].map(([value, name]) =>
            `<option value="${value}" ${(state.scene_grid?.ambient_light || "bright") === value ? "selected" : ""}>${name}</option>`).join("")}
        </select></label>
        <button class="btn" type="button" data-shared-command="save-vision">Применить</button>
      </div>
      <button class="btn shared-combat-finish" type="button" data-shared-command="finish">Завершить бой</button>
    </details>` : ""}
      </aside>` : ""}
    </div>` : ""}
  </div>`;

  root.querySelector("[data-prepare-fort]")?.addEventListener("click", async ({currentTarget:button})=>{
    button.disabled = true;
    try {
      const result = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`,
        {expected_revision:state.revision,scene_preset:"river-fort"},["PATCH"]);
      if (result.table.combat.revision > table.sharedCombat.revision) table.sharedCombat = result.table.combat;
      if (getActiveTable()===table) renderMasterRoom();
    } catch (error) {
      button.disabled = false;
      showToast(error.message || "Не удалось открыть карту");
    }
  });
  if (preparing) {
    const prep = root.querySelector(".battle-prep");
    const chosen = table.preflight || (table.preflight = new Map());
    for (const control of prep.querySelectorAll("input")) {
      const key = control.hasAttribute("data-shared-surprised") ? "surprise-"+control.value :
        control.hasAttribute("data-auto-surprise") ? "auto" : control.type==="checkbox" ? "initiative" : "enemy";
      const field = control.type==="checkbox" ? "checked" : "value";
      if (chosen.has(key)) control[field] = chosen.get(key);
      control.addEventListener("input",()=>chosen.set(key,control[field]));
    }
    const field = root.querySelector(".gm-field");
    field?.querySelector(".master-runtime-scene-map-empty")?.remove();
    const board = field?.querySelector(".master-runtime-scene-map");
    for (const actor of surpriseCandidates) {
      const pos = state.scene_grid.starts?.[actor.entry_id];
      if (!pos || !board) continue;
      const marker = document.createElement("span");
      marker.className = "scene-start" + (actor.entry_id.startsWith("enemy:") ? " hostile" : "");
      marker.style.left = (100*pos[0]*cellSize/mapWidth)+"%";
      marker.style.top = (100*pos[1]*cellSize/mapHeight)+"%";
      marker.textContent = actor.name;
      board.append(marker);
    }
    const tools = root.querySelector(".gm-scene-tools");
    if (field && tools) field.after(tools);
  }
  if (state.active) delete table.preflight;
  bindSceneAssets({root,table,headers:getHeaders(),notify:showToast,search:apiGet,save(result){
    if (result.revision > table.sharedCombat.revision) table.sharedCombat=result;
    if (getActiveTable()===table) renderMasterRoom();
  }});
  const gmField = root.querySelector(".gm-field");
  function centerScene() {
    if (!gmField || table.fitScene) return;
    const token = [...gmField.querySelectorAll("[data-master-runtime-map-token-entry]")]
      .find(node => node.dataset.masterRuntimeMapTokenEntry === inspected?.entry_id);
    if (!token) return;
    const r = token.getBoundingClientRect(), box = gmField.getBoundingClientRect();
    gmField.scrollBy(r.left + r.width/2 - box.left - box.width/2, r.top + r.height/2 - box.top - box.height/2);
  }
  root.querySelector("[data-gm-scale]")?.addEventListener("click", event => {
    table.fitScene = !table.fitScene;
    gmField.classList.toggle("fit",table.fitScene);
    event.currentTarget.textContent = table.fitScene ? (preparing ? "Увеличить" : "К участнику") : "Вся карта";
    centerScene();
    layoutNames();
  });
  centerScene();
  function layoutNames() {
    const labels = [...root.querySelectorAll(".shared-combat-map .field-name")];
    labels.forEach(label=>label.classList.remove("above-token","crowded"));
    const occupied = labels.map(label=>label.previousElementSibling.getBoundingClientRect());
    const overlaps = r => occupied.some(b=>r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
    for (const label of labels) {
      if (overlaps(label.getBoundingClientRect())) label.classList.add("above-token");
      const box = label.getBoundingClientRect();
      if (overlaps(box)) label.classList.add("crowded");
      else occupied.push(box);
    }
  }
  layoutNames();
  const field = root.querySelector(".player-field");
  const restoreChoice = !canManage && setupCombatBar(root, ownEntry, false, table);
  if (field) {
    const hero = Array.from(field.querySelectorAll("[data-master-runtime-map-token-entry]"))
      .find(node => node.dataset.masterRuntimeMapTokenEntry === ownEntry?.entry_id);
    const anchor = hero || field.querySelector(".is-current-turn");
    if (previousField?.dataset.table === field.dataset.table) {
      field.scrollLeft = previousView.x;
      field.scrollTop = previousView.y;
    } else if (anchor) {
      field.scrollLeft = anchor.offsetLeft - field.clientWidth / 2;
      field.scrollTop = anchor.offsetTop - field.clientHeight / 2;
    }
  }

  root.querySelectorAll("[data-shared-section-link]").forEach((button) => {
    button.addEventListener("click", () => {
      const section = root.querySelector(`[data-shared-section="${button.dataset.sharedSectionLink}"]`);
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    });
  });
  const initiative = root.querySelector("[data-shared-initiative]");
  const currentCard = initiative?.querySelector('[aria-current="step"]');
  if (currentCard && initiative.scrollWidth > initiative.clientWidth) {
    const bounds = initiative.getBoundingClientRect();
    const card = currentCard.getBoundingClientRect();
    if (card.right > bounds.right || card.left < bounds.left) {
      initiative.scrollLeft += card.left - bounds.left - (bounds.width - card.width) / 2;
    }
  }
  function bindEquipmentReview() {
    const checkEquipment = root.querySelector("[data-equipment-check]");
    if (checkEquipment) {
      const review = root.querySelector("[data-equipment-review]");
      const message = review.querySelector("[role=status]");
      const apply = review.querySelector("[data-equipment-apply]");
      const cancel = review.querySelector("[data-equipment-cancel]");
      const actor = state.entries.find(row => row.entry_id === table.sharedInspectedEntryId);
      const path = `/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/equipment/${encodeURIComponent(actor.entry_id)}`;
      let preview;
      checkEquipment.onclick = async () => {
        checkEquipment.disabled = true;
        preview = await apiGet(path);
        checkEquipment.disabled = false;
        if (!review.isConnected) return;
        review.hidden = false;
        checkEquipment.hidden = true;
        if (!preview || preview.expected_revision !== state.revision) {
          message.textContent = "Сверка недоступна. Проверь сохранённый КД и обнови бой.";
          cancel.focus();
          return;
        }
        const changed = actor.ac !== preview.ac || actor.free_hand !== preview.free_hand;
        const hand = free => free ? "есть свободная рука" : "обе руки заняты";
        const hands = actor.free_hand === preview.free_hand ? hand(actor.free_hand)
          : `${hand(actor.free_hand)} → ${hand(preview.free_hand)}`;
        const armor = preview.legacy ? `КД ${actor.ac} сохранён. Нет исходного КД листа.`
          : `КД в бою ${actor.ac} → ${preview.ac} · в ЛСС ${preview.sheet_ac}`;
        message.textContent = `${armor} · ${hands}. ${changed ? "Без расхода действия." : "Изменений нет."}`;
        apply.hidden = !changed;
        (changed ? apply : cancel).focus();
      };
      cancel.onclick = () => {
        review.hidden = true;
        apply.hidden = true;
        checkEquipment.hidden = false;
        checkEquipment.focus();
      };
      apply.onclick = async () => {
        apply.disabled = cancel.disabled = true;
        const { expected_revision, sheet_ac, free_hand } = preview;
        const saved = await apiWrite(path, { expected_revision, sheet_ac, free_hand }, ["POST"]);
        if (saved?.revision > table.sharedCombat.revision) table.sharedCombat = saved;
        if (getActiveTable() !== table) return;
        if (!saved) {
          await refreshSharedCombat(table);
          showToast("Сверка отклонена. Проверь захваты и повтори сверку.");
        } else {
          showToast("Сверка с ЛСС сохранена");
        }
        if (getActiveTable() === table) renderMasterRoom();
      };
    }
  }
  const slot = root.querySelector("[data-inspection-slot]");
  function inspect(id) {
    const row = state.entries.find(e => e.entry_id === id);
    inspected = row || active;
    table.sharedInspectedEntryId = row?.entry_id;
    slot.innerHTML = inspectionCard(row);
    for (const button of root.querySelectorAll("[data-shared-inspect]")) {
      button.setAttribute("aria-pressed", String(button.dataset.sharedInspect === row?.entry_id));
    }
    if (!row) return;
    bindEquipmentReview();
    slot.querySelector("[data-inspect-close]").onclick = () => inspect(null);
    const target = slot.querySelector("[data-inspect-target]");
    const attack = root.querySelector("[data-shared-attack-target]");
    if (attack && [...attack.options].some(o=>o.value===id && !o.disabled)) {
      target.hidden = false;
      target.onclick = () => {
        attack.value = id;
        attack.dispatchEvent(new Event("change",{bubbles:true}));
        attack.focus();
      };
    }
  }
  if (slot) {
    setupCombatBar(root, ownEntry, true);
    inspect(table.sharedInspectedEntryId);
    root.querySelectorAll("[data-shared-inspect]").forEach(button => {
      button.onclick = () => {
        const id = button.dataset.sharedInspect;
        inspect(table.sharedInspectedEntryId === id ? null : id);
        if (table.fitScene) root.querySelector("[data-gm-scale]").click();
        else centerScene();
      };
    });
  }
  root.querySelector("[data-master-shared-combat]").addEventListener("change", async ({target}) => {
    if (!target.matches("[data-reaction-owner]")) return;
    const {reactionOwner, reactionKey} = target.dataset;
    target.disabled = true;
    openPanels["reactions-" + reactionOwner] = true;
    try {
      const saved = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/reaction-mode`, {
        expected_revision:state.revision, entry_id:reactionOwner, key:reactionKey, mode:target.value,
      }, ["POST"]);
      if (saved?.revision > table.sharedCombat.revision) table.sharedCombat = saved;
    } catch (error) {
      window.alert(error.message || "Не удалось изменить реакцию");
    }
    if (getActiveTable() === table) renderMasterRoom();
  });
  root.querySelectorAll("[data-shared-disclosure]").forEach((details) => {
    details.addEventListener("toggle", () => { openPanels[details.dataset.sharedDisclosure] = details.open; });
  });
  const allocationPanel = root.querySelector("[data-shared-healing-allocation]");
  const allocationInputs = Array.from(allocationPanel?.querySelectorAll("[data-shared-healing-amount]") || []);
  const allocationSubmit = allocationPanel?.querySelector("[data-shared-healing-submit]");
  const healingAllocations = () => allocationInputs.map((input) => ({
    target_entry_id: input.dataset.sharedHealingAmount, amount: Number(input.value),
  })).filter((row) => row.amount > 0);
  const updateAllocation = () => {
    if (!allocationSubmit) return;
    const amounts = healingAllocations();
    const spent = amounts.reduce((total, row) => total + row.amount, 0);
    const budget = allocationFeature.allocation.budget;
    allocationPanel.querySelector("[data-shared-healing-budget]").textContent = `Распределено ${spent} из ${budget} ХП`;
    allocationSubmit.disabled = !allocationFeature.available || !spent || spent > budget ||
      allocationInputs.some((input) => !input.validity.valid);
    table.sharedHealingAllocation = { actorId: active.entry_id, featureId: allocationFeature.id,
      amounts: Object.fromEntries(amounts.map((row) => [row.target_entry_id, row.amount])) };
  };
  allocationInputs.forEach((input) => input.addEventListener("input", updateAllocation));
  updateAllocation();
  let mapAction = null;
  const spellPicker = root.querySelector("[data-shared-spell-index]");
  const slotPicker = root.querySelector("[data-cast-slot]");
  const castLevel = () => Number(slotPicker?.value || 0);
  function updateSlotChoices(spell,preferred) {
    if(!slotPicker) return;
    const slots=safeArray(spell?.slots);
    slotPicker.closest("label").hidden=!slots.length;
    slotPicker.innerHTML=slots.map(s=>{
      const parts=[s.level+" круг", "осталось "+s.remaining];
      if(s.dice) parts.push(s.dice+(s.life_bonus?" + "+s.life_bonus+" (Жизнь)":""));
      if(s.hp_max_bonus) parts.push("+"+s.hp_max_bonus+" ОЗ");
      if(s.target_limit>1) parts.push((spell.mode==="projectiles"?"снарядов ":"целей до ")+s.target_limit);
      return `<option value="${s.level}">${escapeHtml(parts.join(" · "))}</option>`;
    }).join("");
    if(slots.some(s=>s.level===preferred)) slotPicker.value=String(preferred);
    if(spellPicker.selectedOptions[0]) spellPicker.selectedOptions[0].dataset.targetLimit=
      slots.find(s=>s.level===castLevel())?.target_limit || spell?.target_limit || 1;
  }
  const spellTargetPicker = root.querySelector("[data-shared-spell-target]");
  const projectileTargets = root.querySelector("[data-shared-projectiles]");
  const picksProjectiles = () => spellPicker?.selectedOptions[0]?.dataset.spellMode === "projectiles";
  const projectilePickers = () => Array.from(projectileTargets?.querySelectorAll("select") || []);
  const selectedSpellTargets = () => picksProjectiles()
    ? projectilePickers().map((picker) => picker.value)
    : Array.from(spellTargetPicker.selectedOptions, (option) => option.value);
  const updateCastButton = () => {
    const option = spellPicker.selectedOptions[0];
    const ground = Number(option?.dataset.spellGround || 0) > 0;
    const groundButton = root.querySelector("[data-shared-ground-mode]");
    const castButton = root.querySelector('[data-shared-command="cast"]:not([data-shared-area-confirm])');
    groundButton.hidden = !ground;
    groundButton.disabled = !option || option.disabled;
    castButton.hidden = ground;
    spellTargetPicker.closest("label").hidden = ground || picksProjectiles();
    const count = selectedSpellTargets().filter(Boolean).length;
    const limit = Number(option?.dataset.targetLimit);
    const spell = spells.find(item => String(item.index) === option?.value);
    const hints = ground || !spell ? [] : [...new Set(selectedSpellTargets().filter(Boolean))]
      .map(id => actionHint(mapEntries.get(id), spell)).filter(Boolean);
    const blocked = hints.some(hint => hint.blocked);
    const labels = hints.map(hint => hint.text);
    if (!ground && picksProjectiles() && count !== limit) labels.push(`Назначено снарядов ${count} из ${limit}`);
    if (!ground && !picksProjectiles() && count > limit) labels.push(`Выберите не больше ${limit} целей`);
    showShot(root.querySelector("[data-cast-info]"), labels.length ? {blocked:blocked || count > limit,text:labels.join(" • ")} : null);
    castButton.disabled =
      blocked || ground || !option || option.disabled || count < 1 || count > limit || (picksProjectiles() && count !== limit);
  };
  function renderProjectilePickers() {
    if (!projectileTargets) return;
    const show = picksProjectiles();
    projectileTargets.hidden = !show;
    spellTargetPicker.closest("label").hidden = show;
    projectileTargets.innerHTML = show ? Array.from(
      { length: Number(spellPicker.selectedOptions[0].dataset.targetLimit) },
      (_, index) => `<label>Снаряд ${index + 1}<select data-shared-projectile-target>
        <option value="">Выбери цель</option>${spellTargetPicker.innerHTML}</select></label>`
    ).join("") : "";
    for (const picker of projectilePickers()) picker.addEventListener("change", rememberSpellTargets);
  }
  slotPicker?.addEventListener("change",()=>{
    rememberSpellTargets();
    spellPicker.dispatchEvent(new Event("change"));
  });
  spellPicker?.addEventListener("change", () => {
    const option = spellPicker.selectedOptions[0];
    mapAction = spells.find(item => String(item.index) === option?.value);
    const plan=table.sharedSpellTargetPlan;
    updateSlotChoices(mapAction,plan?.actorId===active?.entry_id && plan?.spellIndex===spellPicker.value ? plan.slotLevel : null);
    const limit = Number(option?.dataset.targetLimit || 1);
    spellTargetPicker.multiple = limit > 1;
    spellTargetPicker.size = limit > 1 ? 4 : 1;
    root.querySelector("[data-shared-spell-target-label]").textContent = limit > 1 ? `Цели · до ${limit}` : "Цель";
    spellTargetPicker.innerHTML = renderSharedSpellTargets(state.entries, active, option?.dataset.spellMode, option?.dataset.effectAlliesOnly !== "false", option?.dataset.spellSelfOnly === "true", option?.dataset.spellAllowDowned === "true", JSON.parse(option?.dataset.spellEligible || "null"));
    renderProjectilePickers();
    restoreSpellTargets();
    updateCastButton();
    updateTargetHighlight();
  });
  const primaryAttack = root.querySelector("[data-shared-attack-target]");
  const tokenButtons = Array.from(root.querySelectorAll(".shared-combat-map [data-master-runtime-map-token-entry]"));
  const targetStatus = root.querySelector("[data-shared-map-selection]");
  const singleTargetPickers = Array.from(root.querySelectorAll(
    "[data-shared-approach-target], [data-shared-heal-target], [data-shared-vow-target], [data-shared-first-aid-target], [data-shared-move-mark]"
  ));
  const flurryPickers = Array.from(root.querySelectorAll("[data-shared-flurry-target]"));
  const findTargetOption = (picker, id) => picker && Array.from(picker.options).find((option) => option.value === id);
  const setTarget = (picker, id) => {
    if (findTargetOption(picker, id)) picker.value = id;
  };
  const rememberSpellTargets = () => {
    table.sharedSpellTargetPlan = {
      actorId: active?.entry_id, spellIndex: spellPicker.value, slotLevel:castLevel(),
      ids: selectedSpellTargets(), projectiles: picksProjectiles(),
    };
    updateCastButton();
    updateTargetHighlight();
  };
  function restoreSpellTargets() {
    if (!spellTargetPicker) return;
    const saved = table.sharedSpellTargetPlan;
    if (saved && saved.actorId === active?.entry_id && saved.spellIndex === spellPicker.value) {
      if (picksProjectiles()) {
        projectilePickers().forEach((picker, index) => setTarget(picker, saved.ids[index]));
      } else if (spellTargetPicker.multiple) {
        for (const option of spellTargetPicker.options) option.selected = saved.ids.includes(option.value);
      } else {
        setTarget(spellTargetPicker, saved.ids[0]);
      }
    } else if (!spellTargetPicker.multiple) {
      setTarget(spellTargetPicker, table.sharedMapTargetId);
    }
  }
  const strikes = Array.from(root.querySelectorAll("[data-shared-strike]"));
  function actionHint(entry, action) {
    const preview = entry?.attack_preview;
    if (!preview) return null;
    const healing = action.mode === "heal" || action.id === "lay_on_hands";
    let reason = "";
    if (preview.blocked) reason = preview.blocked === "full" ? "Полное укрытие" : "Цель не видна";
    else if (healing && !preview.healable) reason = "Лечение недоступно";
    else if (preview.dead) reason = "Цель погибла";
    else if (action.id === "vow_of_enmity" && !preview.conscious) reason = "Цель без сознания";
    else if (preview.distance > action.range_ft) reason = `Вне дальности · предел ${action.range_ft} фт.`;
    const parts = [entry.name];
    if (preview.distance != null) parts.push(preview.distance ? preview.distance + " фт." : "На себя");
    if (reason) parts.push(reason);
    else if (preview.cover && (action.cover_applies || action.id === "flurry_of_blows"))
      parts.push(`Укрытие +${preview.cover} к ${action.cover_applies === "dex" ? "спасброску Ловкости" : "КД"}`);
    return {blocked:Boolean(reason),text:parts.join(" · ")};
  }
  const featurePickers = [[layOnHands,"[data-shared-heal-target]"],[vow,"[data-shared-vow-target]"],
    [flurry,"[data-shared-flurry-target]"]].filter(([feature]) => feature);
  function refreshFeatureHints() {
    for (const [feature, selector] of featurePickers) {
      const pickers = Array.from(root.querySelectorAll(selector));
      const button = root.querySelector(`[data-feature-id="${feature.id}"]`);
      if (!button || !pickers.length) continue;
      const hints = [...new Set(pickers.map(picker => picker.value))]
        .map(id => actionHint(mapEntries.get(id),feature)).filter(Boolean);
      let output = button.previousElementSibling;
      if (!output?.hasAttribute("data-feature-hint")) {
        output = document.createElement("output");
        output.className = "shared-shot-info";
        output.dataset.featureHint = feature.id;
        button.before(output);
      }
      const blocked = hints.some(hint => hint.blocked);
      showShot(output, hints.length ? {blocked,text:feature.name + " · " + hints.map(hint => hint.text).join(" • ")} : null);
      button.disabled = !feature.available || blocked;
    }
  }
  for (const [feature,selector] of featurePickers) root.querySelectorAll(selector).forEach(p => p.addEventListener("change", () => {
    mapAction = feature;
    table.sharedMapTargetId = p.value;
    updateTargetHighlight();
  }));
  function refreshMapHint() {
    if (!mapAction) return;
    const node = root.querySelector("[data-map-shot]");
    const id = table.sharedMapTargetId;
    const entry = mapEntries.get(id);
    if (!entry || mapAction.ground_square_ft || mapAction.area) return showShot(node,null);
    const picker = mapAction.mode ? spellTargetPicker :
      root.querySelector(featurePickers.find(([feature]) => feature === mapAction)[1]);
    const hint = findTargetOption(picker,id) ? actionHint(entry,mapAction) :
      {blocked:true,text:entry.name + " · Недопустимая цель"};
    showShot(node,hint && {...hint,text:mapAction.name + " · " + hint.text});
  }
  function shotInfo(id, option) {
    if (id === active?.entry_id) return null;
    const preview = mapEntries.get(id)?.attack_preview;
    if (!preview || !option) return null;
    if (preview.blocked) return {blocked:true, text:preview.blocked === "full" ? "Полное укрытие" : "Цель не видна"};
    const maneuver = Object.hasOwn(maneuverNames, option.index);
    const limit = option.normal_range ? option.long_range : option.reach;
    const tooFar = preview.distance > limit;
    const tooBig = maneuver && !preview.maneuver_size_ok;
    const parts = [option.name, preview.distance + " фт."];
    if (!maneuver) parts.push(preview.cover ? "Укрытие +" + preview.cover + " к КД" : "Без укрытия");
    if (tooFar) parts.push("Вне дальности · предел " + limit + " фт.");
    else if (tooBig) parts.push("Цель слишком крупная");
    else if (option.normal_range && preview.distance > option.normal_range) parts.push("Помеха из-за дальности");
    return {text:parts.join(" · "), blocked:tooFar || tooBig};
  }
  function showShot(node, info) {
    if (!node) return;
    node.hidden = !info;
    node.textContent = info?.text || "";
    node.classList.toggle("is-blocked", Boolean(info?.blocked));
  }
  function refreshShots() {
    let blocked = false;
    strikes.forEach((row, i) => {
      const value = row.querySelector("[data-shared-attack-index]").value;
      const option = attackOptions.find(item => String(item.index) === value);
      const info = shotInfo(row.querySelector("[data-shared-attack-target]").value, option);
      showShot(row.querySelector("[data-shot-info]"), info);
      if (info?.blocked) blocked = true;
      if (!i) {
        showShot(root.querySelector("[data-map-shot]"), shotInfo(table.sharedMapTargetId, option));
        for (const token of tokenButtons) {
          const hint = shotInfo(token.dataset.masterRuntimeMapTokenEntry, option);
          if (!token.dataset.originalTitle) token.dataset.originalTitle = token.title || "Участник";
          token.title = [token.dataset.originalTitle, hint?.text].filter(Boolean).join(" — ");
        }
      }
    });
    const button = root.querySelector('[data-shared-command="basic-attack"]');
    if (button) {
      button.disabled = blocked;
      if (canManage && active?.entry_type === "enemy" && state.attack_limit === 1 && primaryAttack) {
        const name = mapEntries.get(primaryAttack.value)?.name;
        button.textContent = name ? "⚔ Атаковать · " + name : "⚔ Атаковать";
      }
    }
  }
  strikes.forEach(row => row.addEventListener("change", () => {
    mapAction = null;
    refreshShots();
  }));
  function updateTargetHighlight() {
    refreshShots();
    refreshFeatureHints();
    refreshMapHint();
    const marked = new Set([table.sharedMapTargetId]);
    if (picksProjectiles() || spellTargetPicker?.multiple) {
      for (const id of selectedSpellTargets()) if (id) marked.add(id);
    }
    for (const button of tokenButtons) {
      const id = button.dataset.masterRuntimeMapTokenEntry;
      button.setAttribute("aria-label", `Выбрать: ${mapEntries.get(id)?.name || "Участник"}`);
      button.setAttribute("aria-pressed", String(marked.has(id)));
      button.classList.toggle("shared-map-target", marked.has(id));
    }
    if (targetStatus) {
      const names = Array.from(marked, (id) => mapEntries.get(id)?.name).filter(Boolean);
      targetStatus.hidden = names.length === 0;
      targetStatus.textContent = names.length ? `Выбрано на карте: ${names.join(", ")}` : "";
    }
  }
  function selectMapTarget(id) {
    if (!mapEntries.has(id)) return;
    const allocationInput = allocationPanel?.open && allocationInputs.find((input) => input.dataset.sharedHealingAmount === id);
    if (allocationInput) {
      table.sharedMapTargetId = id;
      allocationInput.focus();
      updateTargetHighlight();
      return;
    }
    const spellOption = findTargetOption(spellTargetPicker, id);
    if (spellOption && picksProjectiles()) {
      const picker = projectilePickers().find((select) => !select.value);
      if (!picker) {
        showToast("Все снаряды назначены. Цель можно поменять в списке снаряда.");
        return;
      }
      picker.value = id;
      table.sharedMapTargetId = id;
      rememberSpellTargets();
      return;
    }
    if (spellOption && spellTargetPicker.multiple) {
      const limit = Number(spellPicker.selectedOptions[0]?.dataset.targetLimit || 1);
      if (!spellOption.selected && spellTargetPicker.selectedOptions.length >= limit) {
        showToast(`Можно выбрать до ${limit} целей. Нажми на выделенный токен, чтобы снять выбор.`);
        return;
      }
      spellOption.selected = !spellOption.selected;
      table.sharedMapTargetId = spellOption.selected ? id : null;
    } else {
      table.sharedMapTargetId = id;
      setTarget(spellTargetPicker, id);
    }
    setTarget(primaryAttack, table.sharedMapTargetId);
    singleTargetPickers.forEach((picker) => setTarget(picker, table.sharedMapTargetId));
    if (flurryPickers.length) setTarget(flurryPickers[0], table.sharedMapTargetId);
    if (spellOption) rememberSpellTargets();
    else updateTargetHighlight();
  }
  setTarget(primaryAttack, table.sharedMapTargetId);
  singleTargetPickers.forEach((picker) => setTarget(picker, table.sharedMapTargetId));
  setTarget(flurryPickers[0], table.sharedMapTargetId);
  if (spellPicker && table.sharedSpellTargetPlan) {
    const savedOption = Array.from(spellPicker.options).find((option) => option.value === table.sharedSpellTargetPlan.spellIndex && !option.disabled);
    if (savedOption && spellPicker.value !== savedOption.value) {
      spellPicker.value = savedOption.value;
      spellPicker.dispatchEvent(new Event("change"));
    }
  }
  if (restoreChoice) restoreChoice();
  if(spellPicker) spellPicker.dispatchEvent(new Event("change"));
  if (spellTargetPicker) updateCastButton();
  updateTargetHighlight();
  for (const button of tokenButtons) {
    button.addEventListener("click", () => selectMapTarget(button.dataset.masterRuntimeMapTokenEntry));
  }
  primaryAttack?.addEventListener("change", () => {
    table.sharedMapTargetId = primaryAttack.value;
    updateTargetHighlight();
  });
  spellTargetPicker?.addEventListener("change", () => {
    mapAction = spells.find(item => String(item.index) === spellPicker.value);
    table.sharedMapTargetId = spellTargetPicker.multiple ? null : spellTargetPicker.value;
    rememberSpellTargets();
  });

  const sceneMap = root.querySelector(".shared-combat-map .master-runtime-scene-map");
  const riskToggle = root.querySelector("[data-risk-toggle]");
  const riskKey = active && JSON.stringify([state.round,active.entry_id]);
  if (table.riskKey !== riskKey) table.riskKey = null;
  if (sceneMap && riskToggle) {
    const status = root.querySelector("[data-risk-status]");
    let generation = 0;
    async function setRisk(enabled) {
      const current = ++generation;
      table.riskKey = enabled ? riskKey : null;
      riskToggle.setAttribute("aria-pressed", String(enabled));
      sceneMap.querySelector("[data-risk-layer]")?.remove();
      status.textContent = enabled ? "Проверяю обзор…" : "";
      if (!enabled) return;
      try {
        const result = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/stealth-preview`,
          {expected_revision: state.revision}, ["POST"]);
        if (generation !== current || !riskToggle.isConnected) return;
        if (!Array.isArray(result?.cells)) throw new Error();
        const layer = document.createElementNS("http://www.w3.org/2000/svg","svg");
        layer.setAttribute("viewBox",`0 0 ${mapWidth} ${mapHeight}`);
        layer.setAttribute("preserveAspectRatio","none");
        layer.setAttribute("aria-hidden","true");
        layer.dataset.riskLayer = "";
        const paths = ["","",""];
        for (const [ix,iy,risk] of result.cells) {
          const side = cellSize * .93;
          paths[risk] += `M${ix*cellSize-side/2} ${iy*cellSize-side/2}h${side}v${side}h-${side}Z`;
        }
        paths.forEach((d,index) => {
          if (!d) return;
          const path = document.createElementNS(layer.namespaceURI,"path");
          path.setAttribute("d",d);
          path.setAttribute("fill",["#39ce93","#ffc04d","#ff514c"][index]);
          path.setAttribute("fill-opacity",[".23",".35",".42"][index]);
          path.dataset.risk = index;
          layer.append(path);
        });
        sceneMap.append(layer);
        status.innerHTML = result.cells.length ?
          '<span>🟥 Вас увидят</span> <span>🟨 Могут заметить</span> <span>🟩 Вне радиуса</span> · Только видимые противники' :
          "Нет видимых клеток для оценки";
      } catch {
        if (generation !== current || !riskToggle.isConnected) return;
        table.riskKey = null;
        riskToggle.setAttribute("aria-pressed","false");
        status.textContent = "Не удалось обновить обзор";
      }
    }
    riskToggle.addEventListener("click", () => setRisk(table.riskKey !== riskKey));
    if (table.riskKey === riskKey) setRisk(true);
  }
  const routeControls = root.querySelector("[data-shared-route-controls]");
  const jumpToggle = root.querySelector("[data-shared-jump-mode]");
  const areaControls = root.querySelector("[data-shared-area-controls]");
  const areaConfirm = areaControls?.querySelector("[data-shared-area-confirm]");
  let aimedFeature = null;
  let areaAim = null;
  let jumpMode = false;
  let plannedRoute = null;
  let routeLine = null;
  let pinned = false;
  const clearRoute = () => {
    pinned = false;
    plannedRoute = null;
    routeLine?.remove();
    routeLine = null;
    if (routeControls) routeControls.hidden = true;
  };
  function resetAreaHighlights() {
    for (const token of tokenButtons) token.removeAttribute("data-area-hit");
    if (areaConfirm) areaConfirm.disabled = true;
  }
  const clearArea = () => {
    resetAreaHighlights();
    aimedFeature = null;
    areaAim = null;
    if (areaControls) areaControls.hidden = true;
    clearRoute();
  };
  spellPicker?.addEventListener("change", clearArea);
  areaControls?.querySelector("[data-shared-area-cancel]")?.addEventListener("click", clearArea);
  function areaPrompt({shape,length_ft,width_ft}) {
    if(shape==="square") return "Выбери верхнюю левую клетку области";
    if(shape==="circle") return `Круг · радиус ${length_ft} фт. · выбери центр`;
    const label=shape==="cube"?"Куб":shape==="cone"?"Конус":`Линия шириной ${width_ft} фт.`;
    return `${label} · ${length_ft} фт. · выбери направление`;
  }
  for (const button of root.querySelectorAll("[data-shared-area-start]")) {
    button.addEventListener("click", () => {
      clearArea();
      if (jumpMode) jumpToggle.click();
      aimedFeature = classActions.find((feature) => feature.id === button.dataset.featureId);
      areaControls.hidden = false;
      areaConfirm.disabled = true;
      areaConfirm.dataset.featureId = aimedFeature.id;
      areaConfirm.dataset.sharedCommand = "class-action";
      areaControls.querySelector("[data-shared-area-status]").textContent = areaPrompt(aimedFeature.area);
    });
  }
  root.querySelector("[data-shared-ground-mode]")?.addEventListener("click", () => {
    clearArea();
    if (jumpMode) jumpToggle.click();
    const option = spellPicker.selectedOptions[0];
    aimedFeature = { spellIndex: Number(option.value), area: spells.find(s=>s.index===Number(option.value))?.area || { shape: "square", length_ft: Number(option.dataset.spellGround) } };
    areaControls.hidden = false;
    areaConfirm.disabled = true;
    areaConfirm.dataset.sharedCommand = "cast";
    areaControls.querySelector("[data-shared-area-status]").textContent = areaPrompt(aimedFeature.area);
  });
  const persistentTerrain = safeArray(state.spell_terrain);
  if (sceneMap && persistentTerrain.length) {
    const layer = document.createElement("div");
    layer.style.cssText = "position:absolute;inset:0;pointer-events:none";
    for (const [x, y] of persistentTerrain) {
      const cell = document.createElement("span");
      cell.style.cssText = `position:absolute;left:${(x-0.5)*cellSize/mapWidth*100}%;top:${(y-0.5)*cellSize/mapHeight*100}%;width:${cellSize/mapWidth*100}%;height:${cellSize/mapHeight*100}%;background:rgba(120,176,81,.32)`;
      layer.append(cell);
    }
    sceneMap.append(layer);
  }
  const lightTool = root.querySelector("[data-light-tool]");
  if (lightTool && sceneMap) {
    const lights = safeArray(state.scene_grid?.lights);
    const help = root.querySelector("[data-light-help]");
    const terrain = root.querySelector("[data-height-tool]");
    let edgeStart = null;
    let wallStart = null;
    const wallTool = () => terrain.value.startsWith("wall-");
    const corner = event => {
      const rect = sceneMap.getBoundingClientRect();
      const axis = (pos,limit) => Math.min(limit-cellSize/2,Math.max(cellSize/2,(Math.floor(pos*limit/cellSize)+.5)*cellSize));
      return {x:axis((event.clientX-rect.left)/rect.width,mapWidth),y:axis((event.clientY-rect.top)/rect.height,mapHeight)};
    };
    function clearWall() {
      wallStart = null;
      sceneMap.querySelector(".scene-preview")?.remove();
    }
    function previewWall(event) {
      if (!wallStart || !wallTool()) return;
      const end = corner(event);
      if (Math.abs(end.x-wallStart.x) > Math.abs(end.y-wallStart.y)) end.y = wallStart.y;
      else end.x = wallStart.x;
      const draft = {tool:"wall",start:wallStart,current:end};
      let layer = sceneMap.querySelector(".scene-preview");
      if (!layer) {
        layer = document.createElementNS("http://www.w3.org/2000/svg","g");
        layer.classList.add("scene-preview");
        sceneMap.querySelector(".master-runtime-scene-geometry-svg").append(layer);
      }
      layer.innerHTML = scenePreview(state.scene_grid,draft);
      help.textContent = sceneMeasure(state.scene_grid,draft);
      return end;
    }
    sceneMap.addEventListener("pointermove",previewWall);
    const editingRune = () => terrain.value.startsWith("rune-");
    const editingSurface = () => terrain.value === "dry" || Object.hasOwn(surfaceTypes,terrain.value);
    const editingDoor = () => terrain.value.startsWith("door-");
    const editingEdge = () => editingDoor() || ["ladder","rough","clear"].includes(terrain.value);
    terrain.addEventListener("change", () => {
      edgeStart = null;
      clearWall();
      root.querySelector("[data-key-choice]").hidden = !["door-locked","chest-locked"].includes(terrain.value);
      root.querySelector("[data-zone-form]").hidden = !terrain.value.startsWith("zone-") || terrain.value==="zone-remove";
      root.querySelector("[data-chest-form]").hidden = !["chest","chest-locked"].includes(terrain.value);
      clearArea();
      if (jumpMode) jumpToggle.click();
      lightTool.value = "";
      help.textContent = terrain.value.startsWith("merchant-") ? (terrain.value==="merchant-remove" ? "Нажмите на метку торговца." : "Выберите клетку для торговца.") : terrain.value.startsWith("spawn-") ? (terrain.value==="spawn-clear" ? "Нажмите на метку для снятия." : "Отметьте стартовую клетку. Повторный выбор участника позволяет перенести метку.") : wallTool() ? (terrain.value==="wall-remove" ? "Нажмите на преграду для удаления" : "Выберите начало преграды между клетками.") : terrain.value.startsWith("zone-") ? "Выбери центр зоны" : terrain.value.startsWith("chest") ? "Выбери клетку сундука" : editingRune() ? "Выбери клетку руны · обнаружение 14 · снятие и спасбросок 13" : editingSurface() ? "Выбери клетку поверхности" : editingDoor() ? "Выберите клетку с одной стороны двери, затем соседнюю с другой." : editingEdge() ? "Выберите первую клетку перехода. Лестница снимает дополнительную стоимость лазания." : terrain.value ? "Выбери клетку для изменения высоты" : "";
    });
    lightTool.closest("details")?.addEventListener("toggle", event => {
      if (event.currentTarget.open) return;
      terrain.value = "";
      terrain.dispatchEvent(new Event("change"));
    });
    const binding = root.querySelector("[data-light-binding]");
    async function saveGeometry(changes) {
        lightTool.disabled = terrain.disabled = true;
        try {
          const saved = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`,
            {expected_revision:state.revision,scene_grid:{...state.scene_grid,...changes}},["PATCH"]);
          if (!saved?.table?.combat) throw new Error();
          if (saved.table.combat.revision > table.sharedCombat.revision) table.sharedCombat = saved.table.combat;
          if (getActiveTable() === table) renderMasterRoom();
        } catch {
          lightTool.disabled = terrain.disabled = false;
          help.textContent = terrain.value.startsWith("prop-") ? "Не удалось разместить объект. Проверьте занятые клетки и обновите карту." : "Не удалось изменить рельеф";
        }
    }
    const placeObject = bindObjects(sceneMap,terrain,help,state.scene_grid,objects=>saveGeometry({objects}));
    setupScenePalette(terrain,lightTool,binding,help,table);
    root.querySelector("[data-ambient-choice]").addEventListener("change",async ({target})=>{
      target.disabled = true;
      try {
        const saved = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`,
          {expected_revision:state.revision,scene_grid:{...state.scene_grid,ambient_light:target.value}},["PATCH"]);
        if (saved.table.combat.revision > table.sharedCombat.revision) table.sharedCombat = saved.table.combat;
        if (getActiveTable()===table) renderMasterRoom();
      } catch {
        target.value = state.scene_grid.ambient_light || "bright";
        target.disabled = false;
        help.textContent = "Не удалось изменить освещение сцены";
      }
    });
    binding.addEventListener("change", () => lightTool.dispatchEvent(new Event("change")));
    lightTool.addEventListener("change", () => {
      terrain.value = "";
      root.querySelector("[data-zone-form]").hidden = true;
      root.querySelector("[data-chest-form]").hidden = true;
      root.querySelector("[data-key-choice]").hidden = true;
      clearArea();
      if (jumpMode) jumpToggle.click();
      help.textContent = !lightTool.value ? "Источников · " + lights.length :
        binding.value === "carrier" ? "Нажми на токен носителя" :
        lightTool.value === "remove" ? "Нажми на источник" : "Выберите клетку. Радиусы яркого и тусклого света указаны в футах. Непрозрачные стены преграждают свет.";
    });
    for (const control of root.querySelectorAll("[data-shared-ground-mode],[data-shared-area-start],[data-shared-jump-mode]")) {
      control.addEventListener("click", () => { terrain.value = ""; lightTool.value = ""; help.textContent = "Источников · " + lights.length; });
    }
    sceneMap.addEventListener("click", async event => {
      if (!lightTool.value && !terrain.value) return;
      event.stopImmediatePropagation();
      if (lightTool.disabled) return;
      const box = sceneMap.getBoundingClientRect();
      const snap = (ratio, limit) => Math.min(limit, Math.max(0, Math.round(ratio * limit / cellSize) * cellSize));
      const x = snap((event.clientX - box.left) / box.width, mapWidth);
      const y = snap((event.clientY - box.top) / box.height, mapHeight);
      if (terrain.value) {
        const elevations = {...state.scene_grid.elevations};
        const key = [Math.round(x/cellSize),Math.round(y/cellSize)].join(",");
        if (terrain.value.startsWith("zone-")) {
          terrain.disabled = lightTool.disabled = true;
          try {
            const saved=await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/zone`,{
              expected_revision:state.revision,kind:terrain.value.slice(5),cell:key.split(",").map(Number),
              radius:Number(root.querySelector("[data-zone-radius]").value),rounds:Number(root.querySelector("[data-zone-rounds]").value)
            },["POST"]);
            if (!saved?.revision) throw new Error();
            if(saved.revision>table.sharedCombat.revision) table.sharedCombat=saved;
            if(getActiveTable()===table) renderMasterRoom();
          } catch {
            terrain.disabled = lightTool.disabled = false;
            help.textContent="Проверь центр зоны и число раундов";
          }
          return;
        }
        if (terrain.value.startsWith("chest")) {
          const locked = terrain.value==="chest-locked";
          const read = field=>root.querySelector(`[data-${field}]`).value;
          terrain.disabled = lightTool.disabled = true;
          try {
            const saved = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/chest`,{
              expected_revision:state.revision,cell:key.split(",").map(Number),locked,
              method:terrain.value==="chest-remove"?"remove":"place",
              key_id:locked?state.door_keys?.[read("key-item")]?.id:undefined,
              use_id:root.querySelector('[data-use-source="chest"]').value||null,name:read("loot"),quantity:Number(read("loot-count")),rune:read("loot-rune")||null
            },["POST"]);
            if (!saved?.revision) throw new Error();
            if (saved.revision>table.sharedCombat.revision) table.sharedCombat=saved;
            if (getActiveTable()===table) renderMasterRoom();
          } catch {
            terrain.disabled = lightTool.disabled = false;
            help.textContent = "Проверь клетку и количество. Удалять можно только пустой сундук.";
          }
          return;
        }
        let climbs = safeArray(state.scene_grid.climbs);
        const surfaces = {...state.scene_grid.surfaces};
        let doors = safeArray(state.scene_grid.doors);
        const traps = {...state.scene_grid.traps};
        let walls = safeArray(state.scene_grid.walls);
        const starts = {...state.scene_grid.starts};
        const merchants = {...state.scene_grid.merchants};
        let objects = state.scene_grid.objects || [];
        if (terrain.value.startsWith("prop-")) {
          objects = placeObject(key);
          if (!objects) return;
        } else if (terrain.value.startsWith("merchant-")) {
          const marker = event.target.closest("[data-merchant-cell]");
          const cell = marker?.dataset.merchantCell || key;
          if (terrain.value==="merchant-remove") {
            if (!merchants[cell]) {help.textContent="Выберите торговца";return;}
            delete merchants[cell];
          } else {
            const id = Number(terrain.value.slice(9));
            if (merchants[cell] && merchants[cell]!==id) {help.textContent="Здесь уже стоит торговец";return;}
            for (const pos in merchants) if (merchants[pos]===id) delete merchants[pos];
            merchants[cell]=id;
          }
        } else if (terrain.value.startsWith("spawn-")) {
          const occupied = Object.keys(starts).find(id=>starts[id].join(",")===key);
          const actor = surpriseCandidates[Number(terrain.value.slice(6))];
          if (terrain.value === "spawn-clear") {
            if (!occupied) {help.textContent="Выберите занятую клетку";return;}
            delete starts[occupied];
          } else {
            if (!actor || occupied && occupied!==actor.entry_id) {help.textContent="Клетка уже занята";return;}
            starts[actor.entry_id]=key.split(",").map(Number);
          }
        } else if (wallTool()) {
          if (terrain.value === "wall-remove") {
            const id = event.target.closest("[data-scene-object-type=wall]")?.dataset.sceneObjectId;
            if (!id || !walls.some(w=>w.id===id)) { help.textContent="Нажмите точно на линию преграды"; return; }
            walls = walls.filter(w=>w.id!==id);
          } else {
            if (!wallStart) { wallStart = corner(event); previewWall(event); return; }
            const end = previewWall(event);
            if (end.x===wallStart.x && end.y===wallStart.y) return;
            walls = [...walls,{id:makeId("wall"),label:terrain.selectedOptions[0].textContent.split(" ·")[0],
              x1:wallStart.x,y1:wallStart.y,x2:end.x,y2:end.y,height:10,
              blocks_movement:terrain.value!=="wall-screen",blocks_vision:terrain.value!=="wall-open"}];
          }
        } else if (editingRune()) {
          if (terrain.value === "rune-clear") delete traps[key];
          else traps[key] = {kind:terrain.value.slice(5)};
        } else if (editingSurface()) {
          if (terrain.value === "dry") delete surfaces[key];
          else surfaces[key] = terrain.value;
        } else if (editingEdge()) {
          const end = key.split(",").map(Number);
          if (!edgeStart) {
            edgeStart = end;
            help.textContent = terrain.value==="ladder" ? "Теперь выберите соседнюю клетку другой высоты." : "Теперь выбери соседнюю клетку";
            return;
          }
          if (Math.abs(end[0]-edgeStart[0])+Math.abs(end[1]-edgeStart[1]) !== 1) {
            help.textContent = "Нужна соседняя клетка по горизонтали или вертикали";
            return;
          }
          if (!editingDoor() && terrain.value !== "clear" && (elevations[key] || 0) === (elevations[edgeStart.join(",")] || 0)) {
            help.textContent = "Выбери другую высоту или сначала измени рельеф";
            return;
          }
          const match = (a,b) => a.join(",")===edgeStart.join(",") && b.join(",")===key;
          const elsewhere = ({a,b}) => !match(a,b) && !match(b,a);
          if (editingDoor()) {
            doors = doors.filter(elsewhere);
            if (terrain.value !== "door-clear") doors.push({a:edgeStart,b:end,state:terrain.value.slice(5),
              key_id:terrain.value==="door-locked" ? state.door_keys?.[root.querySelector("[data-key-item]").value]?.id : undefined});
          } else {
            climbs = climbs.filter(elsewhere);
            if (terrain.value !== "clear") climbs.push({a:edgeStart,b:end,kind:terrain.value,dc:15});
          }
        } else if (Number(terrain.value)) elevations[key] = Number(terrain.value);
        else delete elevations[key];
        await saveGeometry({elevations,climbs,surfaces,traps,doors,walls,starts,merchants,objects});
        return;
      }
      const portable = binding.value === "carrier";
      const carrier = portable && event.target.closest("[data-master-runtime-map-token-entry]")?.dataset.masterRuntimeMapTokenEntry;
      if (portable && !carrier) { help.textContent = "Выбери токен на карте"; return; }
      const next = lights.filter(source => portable ? source.carrier_id !== carrier :
        source.carrier_id || source.x !== x || source.y !== y);
      if (lightTool.value === "remove") {
        if (next.length === lights.length) { help.textContent = portable ? "У персонажа нет источника" : "В этой клетке нет источника"; return; }
      } else {
        if (next.length >= 32) { help.textContent = "На карте уже 32 источника"; return; }
        const [bright_ft,dim_ft] = lightTool.value.split(",").map(Number);
        next.push({x,y,bright_ft,dim_ft,...(portable ? {carrier_id:carrier} : {})});
      }
      lightTool.disabled = true;
      help.textContent = "Сохраняю…";
      try {
        const saved = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`,
          {expected_revision:state.revision,scene_grid:{...state.scene_grid,lights:next}},["PATCH"]);
        const updated = saved?.table?.combat || saved;
        if (!updated?.revision) throw new Error();
        if (updated.revision > table.sharedCombat.revision) table.sharedCombat = updated;
        if (getActiveTable() === table) renderMasterRoom();
      } catch {
        lightTool.disabled = false;
        help.textContent = "Не удалось изменить свет. Обнови карту.";
      }
    }, true);
  }
  if (areaControls && sceneMap) {
    sceneMap.addEventListener("click", async (event) => {
      if (!aimedFeature || !mapPosition) return;
      event.stopImmediatePropagation();
      const bounds = sceneMap.getBoundingClientRect();
      const toMap = (client, start, size, limit) => Math.max(0, Math.min(limit, (client - start) * limit / size));
      const x = toMap(event.clientX, bounds.left, bounds.width, mapWidth);
      const y = toMap(event.clientY, bounds.top, bounds.height, mapHeight);
      const dx = x - mapPosition.x, dy = y - mapPosition.y;
      const distance = Math.hypot(dx, dy);
      const square = aimedFeature.area.shape === "square";
      resetAreaHighlights();
      const status = areaControls.querySelector("[data-shared-area-status]");
      const circle=aimedFeature.area.shape==="circle";
      if (!square && !circle && distance < 0.1) {
        areaAim = null;
        clearRoute();
        status.textContent = "Выбери направление от персонажа";
        return;
      }
      areaAim = square ? { cell: [Math.round(x / cellSize), Math.round(y / cellSize)] } : { x, y };
      clearRoute();

      const { shape, length_ft, width_ft } = aimedFeature.area;
      const ux = dx / (distance||1), uy = dy / (distance||1);
      const halfWidth = shape === "cone" || shape === "cube" ? length_ft / 2 : width_ft / 2;
      const vertex = (forward, side) => [
        (mapPosition.x + ux * forward - uy * side) / mapWidth * 100,
        (mapPosition.y + uy * forward + ux * side) / mapHeight * 100,
      ];
      const squareVertex = (dx, dy) => [(areaAim.cell[0] * cellSize - cellSize / 2 + dx) / mapWidth * 100,
        (areaAim.cell[1] * cellSize - cellSize / 2 + dy) / mapHeight * 100];
      const points = circle ? Array.from({length:64},(_,i)=>[
        (x+length_ft*Math.cos(i*Math.PI/32))*100/mapWidth,
        (y+length_ft*Math.sin(i*Math.PI/32))*100/mapHeight
      ]) : square ? [squareVertex(0,0), squareVertex(length_ft,0), squareVertex(length_ft,length_ft), squareVertex(0,length_ft)] :
        shape === "cone" ? [vertex(0, 0), vertex(length_ft, halfWidth), vertex(length_ft, -halfWidth)]
        : [vertex(0, halfWidth), vertex(length_ft, halfWidth), vertex(length_ft, -halfWidth), vertex(0, -halfWidth)];
      const ns = "http://www.w3.org/2000/svg";
      routeLine = document.createElementNS(ns, "svg");
      routeLine.setAttribute("class", "shared-map-route");
      routeLine.setAttribute("viewBox", "0 0 100 100");
      routeLine.setAttribute("preserveAspectRatio", "none");
      routeLine.setAttribute("aria-hidden", "true");
      const polygon = document.createElementNS(ns, "polygon");
      polygon.setAttribute("points", points.map((point) => point.join(",")).join(" "));
      polygon.setAttribute("fill", "#f7b258");
      polygon.setAttribute("fill-opacity", "0.28");
      polygon.setAttribute("stroke", "#f7b258");
      polygon.setAttribute("stroke-width", "0.3");
      routeLine.append(polygon);
      sceneMap.append(routeLine);
      const aim = areaAim;
      status.textContent = "Проверяю цели…";
      try {
        const preview = await apiWrite(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/area-preview`, {
          expected_revision: state.revision,
          ...(aimedFeature.spellIndex!=null ? {slot_level:castLevel()} : {}),
          ...(square ? { spell_index: aimedFeature.spellIndex, ground_cell: aim.cell }
                     : aimedFeature.spellIndex!=null ? { spell_index: aimedFeature.spellIndex, area_aim: aim }
                     : { feature_id: aimedFeature.id, area_aim: aim }),
        }, ["POST"]);
        if (aim !== areaAim || !sceneMap.isConnected) return;
        if (!Array.isArray(preview?.target_ids)) throw new Error();
        polygon.setAttribute("fill-opacity","0.05");
        const fill = document.createElementNS(ns,"path");
        const w=cellSize*100/mapWidth,h=cellSize*100/mapHeight;
        fill.setAttribute("d",safeArray(preview.cells).map(([i,j])=>`M${(i-.5)*w},${(j-.5)*h}h${w}v${h}h-${w}Z`).join(""));
        fill.setAttribute("fill","#ffc05e");
        fill.setAttribute("fill-opacity","0.34");
        fill.setAttribute("data-area-cells",String(preview.cells?.length||0));
        routeLine.append(fill);
        const hits = new Set(preview.target_ids);
        const allies = [], others = [];
        for (const token of tokenButtons) {
          const id = token.dataset.masterRuntimeMapTokenEntry;
          const entry = mapEntries.get(id);
          if (!hits.has(id) || !entry) continue;
          const ally = entry.entry_type === active.entry_type;
          token.dataset.areaHit = ally ? "ally" : "enemy";
          (ally ? allies : others).push(id === active.entry_id ? "вы" : entry.name);
        }
        status.textContent = [allies.length && "⚠ Свои в области — " + allies.join(", "),
          others.length && "Противники — " + others.join(", ")].filter(Boolean).join(" · ") || "Видимых целей нет";
        areaConfirm.disabled = false;
      } catch {
        if (aim === areaAim) status.textContent = "Не удалось проверить область. Проверь дальность, стены и границы карты.";
      }
    }, true);
  }
  jumpToggle?.addEventListener("click", () => {
    clearArea();
    jumpMode = !jumpMode;
    jumpToggle.setAttribute("aria-pressed", String(jumpMode));
    jumpToggle.textContent = jumpMode ? "Выбери клетку приземления" : `Прыжок · до ${jumpDistance} фт.`;
    clearRoute();
  });
  if (routeControls && sceneMap) {
    sceneMap.classList.add("route-enabled");
    function plan(event, preview) {
      if (event.target.closest(".map-merchant")) return;
      if (table.sharedRouteRunning || aimedFeature || (preview && pinned) || lightTool?.value || root.querySelector("[data-height-tool]")?.value) return;
      const button = event.target.closest("button");
      if (button && !button.hasAttribute("data-shared-map-step")) {
        if (preview && !pinned) clearRoute();
        return;
      }
      const bounds = sceneMap.getBoundingClientRect();
      const x = Math.round((button ? Number(button.dataset.cellX) : (event.clientX - bounds.left) * mapWidth / bounds.width) / cellSize);
      const y = Math.round((button ? Number(button.dataset.cellY) : (event.clientY - bounds.top) * mapHeight / bounds.height) / cellSize);
      const last = plannedRoute?.steps.at(-1);
      if (last && last.x === x && last.y === y) {
        if (preview) return;
        if (pinned) {
          routeControls.querySelector('[data-shared-command="follow-route"]').click();
          return;
        }
      }
      clearRoute();
      if (jumpMode) {
        const dx = x - Math.round(mapPosition.x / cellSize);
        const dy = y - Math.round(mapPosition.y / cellSize);
        const cells = Math.abs(dx) + Math.abs(dy);
        if (cells > 0 && !(dx && dy) && cells * cellSize <= jumpDistance &&
            !solidTiles(state.scene_grid.objects).some(([u,v])=>{
              const side=getCombatEntryFootprintCells(active);
              return u>=Math.min(x,x-dx) && u<Math.max(x,x-dx)+side && v>=Math.min(y,y-dy) && v<Math.max(y,y-dy)+side;
            }) &&
            sharedFootprintFits(state.scene_grid, active, x * cellSize, y * cellSize) &&
            !sharedFootprintOccupied(mapCombat.entries, active, x * cellSize, y * cellSize, cellSize)) {
          const direction = dx ? (dx > 0 ? "e" : "w") : (dy > 0 ? "s" : "n");
          plannedRoute = { jumpCells: cells, steps: [{ x, y, direction }], cost: cells * cellSize };
        }
      } else {
        plannedRoute = findSharedMapRoute(travelGrid, mapCombat.entries, active, [x, y], dragged, stationary);
      }
      if (!plannedRoute) {
        if (x*cellSize !== mapPosition.x || y*cellSize !== mapPosition.y) {
          const cx = x*cellSize/mapWidth*100, cy = y*cellSize/mapHeight*100;
          const dx = 900/bounds.width, dy = 900/bounds.height;
          routeLine = document.createElementNS("http://www.w3.org/2000/svg","svg");
          routeLine.setAttribute("class","shared-map-route blocked");
          routeLine.setAttribute("viewBox","0 0 100 100");
          routeLine.setAttribute("preserveAspectRatio","none");
          routeLine.innerHTML = `<path d="M${cx-dx} ${cy-dy}l${2*dx} ${2*dy}M${cx+dx} ${cy-dy}l${-2*dx} ${2*dy}"/>`;
          sceneMap.append(routeLine);
        }
        if (preview) return;
        showToast(jumpMode ? "Выбери клетку по прямой в пределах прыжка" : "Не удалось построить путь в пределах оставшегося движения");
        return;
      }
      const ns = "http://www.w3.org/2000/svg";
      routeLine = document.createElementNS(ns, "svg");
      routeLine.setAttribute("class", "shared-map-route");
      routeLine.setAttribute("viewBox", "0 0 100 100");
      routeLine.setAttribute("preserveAspectRatio", "none");
      routeLine.setAttribute("aria-hidden", "true");
      const line = document.createElementNS(ns, "polyline");
      line.setAttribute("points", [
        [mapPosition.x, mapPosition.y], ...plannedRoute.steps.map((item) => [item.x * cellSize, item.y * cellSize]),
      ].map(([px,py]) => `${px / mapWidth * 100},${py / mapHeight * 100}`).join(" "));
      routeLine.append(line);
      sceneMap.append(routeLine);
      const text = routeControls.querySelector("[data-shared-route-summary]");
      text.textContent = plannedRoute.jumpCells ? `Прыжок · ${plannedRoute.cost} фт.` :
        `${plannedRoute.steps.length} кл. · ${plannedRoute.cost} фт.${canManage ? "" : " по видимой карте"}`;
      if (!plannedRoute.jumpCells) {
        const types = new Set(plannedRoute.steps.flatMap(step=>step.terrain));
        const rises = plannedRoute.steps.map(step=>step.rise);
        const up = rises.reduce((sum,z)=>sum+Math.max(0,z),0);
        const down = rises.reduce((sum,z)=>sum+Math.max(0,-z),0);
        if (up) text.textContent += ` · подъём ${up} фт.`;
        if (down) text.textContent += ` · спуск ${down} фт.`;
        if (rises.some(z=>z<=-10)) text.textContent += " · риск падения";
        for (const type of types) text.textContent += " · " + surfaceTypes[type][0];
      }
      routeControls.querySelector('[data-shared-command="follow-route"]').textContent = plannedRoute.jumpCells ? "Прыгнуть" : "Пройти маршрут";
      pinned = !preview;
      routeControls.hidden = preview;
      routeLine.classList.toggle("pinned", pinned);
      const end = document.createElementNS(ns,"ellipse");
      for (const [k,v] of Object.entries({cx:x*cellSize/mapWidth*100,cy:y*cellSize/mapHeight*100,rx:800/bounds.width,ry:800/bounds.height})) end.setAttribute(k,v);
      routeLine.append(end);
    }
    sceneMap.addEventListener("click", event => plan(event,false),true);
    sceneMap.addEventListener("pointermove", event => {
      if (event.pointerType === "mouse" && !event.buttons) plan(event,true);
    });
    sceneMap.addEventListener("pointerleave", () => { if (!pinned && !table.sharedRouteRunning) clearRoute(); });


  }
  async function sendStep(base, revision, direction, bonusApproach = false, jumpCells = 0, confirmFall = false, climb = false) {
    const reply = await fetch(`${base}/step`, {
      method: "POST", headers: getHeaders(true), body: JSON.stringify({
        expected_revision: revision, entry_id: active.entry_id, direction, bonus_approach: bonusApproach, jump_cells: jumpCells, confirm_fall: confirmFall, climb,
      }),
    }).catch(() => null);
    const result = await reply?.json().catch(() => null);
    if (!confirmFall && result?.detail?.fall_ft) {
      const drop = result.detail.fall_ft;
      if (confirmMasterAction(`Падение с ${drop} фт. Возможный урон ${Math.min(20,Math.floor(drop/10))}к6. Продолжить?`))
        return sendStep(base,revision,direction,bonusApproach,jumpCells,true);
      return {response:null,error:"Шаг отменён"};
    }
    return { response: reply?.ok ? result : null, error: typeof result?.detail === "string" ? result.detail : "" };
  }

  root.querySelector("[data-check-skill]")?.addEventListener("change",event => {
    const skill = state.check_catalog.skills[event.target.value];
    if (skill) root.querySelector("[data-check-stat]").value = skill[1];
  });
  root.querySelector("[data-party-sheets]")?.addEventListener("click",()=>openPartySheets(root,table));
  root.querySelectorAll("[data-shared-command]").forEach((button) => {
    button.addEventListener("click", async () => {
      const command = button.dataset.sharedCommand;
      if (command === "grant-item" && !root.querySelector("[data-pack-name]").value.trim()) return showToast("Укажи название предмета");
      if (command === "lobby") {
        MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_LOBBY_ID;
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (command === "clear-route" && table.sharedRouteRunning) return;
      if (command === "clear-route") {
        clearRoute();
        return;
      }
      if (command === "follow-route" && (!plannedRoute || !pinned || table.sharedRouteRunning)) return;
      const enemyName = root.querySelector("[data-shared-enemy-name]")?.value.trim();
      if (["add-enemy", "add-bestiary"].includes(command) && !enemyName) return showToast("Введи имя противника");
      if (command === "finish" && !confirmMasterAction("Завершить общий бой?")) return;
      if (command.startsWith("check-")) {
        const creating = command === "check-request";
        let payload = {request_id:state.ability_check?.id,entry_id:button.dataset.checkId || null};
        if (creating) {
          const targets = Array.from(root.querySelectorAll("[data-check-target]:checked"),el=>el.value);
          const dc = root.querySelector("[data-check-dc]");
          if (!dc.reportValidity()) return;
          if (!targets.length) {
            root.querySelector("[data-check-error]").textContent = "Выбери участников";
            return;
          }
          payload = {targets,dc:dc.valueAsNumber,expected_revision:state.revision,
            skill:root.querySelector("[data-check-skill]").value || null,
            ability:root.querySelector("[data-check-stat]").value,mode:root.querySelector("[data-check-mode]").value};
        }
        button.disabled = true;
        try {
          const reply = await fetch(`/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat/${creating?"check-request":"check-roll"}`,
            {method:"POST",headers:getHeaders(true),body:JSON.stringify(payload)});
          const result = await reply.json();
          if (!reply.ok) {
            showToast(typeof result.detail === "string" ? result.detail : "Бой изменился. Проверь запрос.");
            await refreshSharedCombat(table);
          } else if (result.revision > table.sharedCombat.revision) {
            table.sharedCombat = result;
            if (getActiveTable() === table) renderMasterRoom();
          }
        } catch { showToast("Не удалось получить результат проверки"); }
        finally { button.disabled = false; }
        return;
      }
      root.querySelectorAll("[data-shared-command]").forEach((item) => { item.disabled = true; });
      const base = `/gm/tables/${encodeURIComponent(table.sharedCombatId)}/combat`;
      const expected_revision = state.revision;
      let response;
      let error = "";
      if (["class-action", "class-rest", "class-long-rest"].includes(command)) {
        response = await apiWrite(`${base}/${command === "class-long-rest" ? "class-rest" : command}`, {
          expected_revision, ...(command === "class-action" ? { feature_id: button.dataset.featureId,
            ...(button.hasAttribute("data-shared-area-confirm") ? {
              area_aim: areaAim,
            } : button.hasAttribute("data-shared-healing-submit") ? {
              healing_allocations: healingAllocations(),
            } : button.dataset.featureId === "lay_on_hands" ? {
              target_entry_id: root.querySelector("[data-shared-heal-target]").value,
              healing_points: Number(root.querySelector("[data-shared-heal-points]").value),
            } : button.dataset.featureId === "vow_of_enmity" ? {
              target_entry_id: root.querySelector("[data-shared-vow-target]").value,
            } : button.dataset.featureId === "flurry_of_blows" ? {
              strike_target_ids: Array.from(root.querySelectorAll("[data-shared-flurry-target]"), (input) => input.value),
              open_hand_choices: flurry.open_hand ? Array.from(root.querySelectorAll("[data-shared-open-hand]"), (input) => {
                const [effect, distance] = input.value.split(":");
                return effect ? { effect, ...(distance ? { push_ft: Number(distance) } : {}) } : null;
              }) : null,
            } : {}),
          } : { rest: command === "class-long-rest" ? "long" : "short" }),
        }, ["POST"]);
      } else if (command === "cast" || command === "basic-attack") {
        const strikes = Array.from(root.querySelectorAll("[data-shared-strike]"), (row) => {
          const value = row.querySelector("[data-shared-attack-index]").value;
          return {
            ...(/^\d+$/.test(value) ? { attack_index: Number(value) } : { maneuver: value }),
            target_entry_id: row.querySelector("[data-shared-attack-target]").value,
          };
        }).filter((strike) => strike.target_entry_id);
        const payload = command === "cast" ? {
          expected_revision,slot_level:castLevel(),
          ...(button.hasAttribute("data-shared-area-confirm") ?
            { spell_index: aimedFeature.spellIndex, ...(areaAim.cell ? {ground_cell:areaAim.cell} : {area_aim:areaAim}) } :
            { spell_index: Number(spellPicker.value), target_entry_ids: selectedSpellTargets() }),
        } : { expected_revision, strikes };
        const reply = await fetch(`${base}/${command === "cast" ? "cast" : "attack"}`, {
          method: "POST", headers: getHeaders(true), body: JSON.stringify(payload),
        }).catch(() => null);
        const result = await reply?.json().catch(() => null);
        if (reply?.ok) response = result;
        else if (typeof result?.detail === "string") error = result.detail;
      } else if (command === "save-vision") {
        const radiusInput = root.querySelector("[data-shared-vision-radius]");
        if (!radiusInput.checkValidity() || !Number.isFinite(radiusInput.valueAsNumber)) {
          showToast("Введи радиус от 5 до 300 фт.");
          renderMasterRoom();
          return;
        }
        const scene_grid = {
          ...state.scene_grid,
          vision_radius_ft: radiusInput.valueAsNumber,
          ambient_light: root.querySelector("[data-shared-ambient-light]").value,
        };
        response = await apiWrite(base, { expected_revision, scene_grid }, ["PATCH"]);
      } else if (command === "move-mark") {
        response = await apiWrite(`${base}/move-mark`, {
          expected_revision, target_entry_id: root.querySelector("[data-shared-move-mark]").value,
        }, ["POST"]);
      } else if (command === "stabilize") {
        response = await apiWrite(`${base}/stabilize`, {
          expected_revision, target_entry_id: root.querySelector("[data-shared-first-aid-target]").value,
        }, ["POST"]);
      } else if (["disengage", "bonus-disengage", "hide", "bonus-hide", "search"].includes(command)) {
        const bonus = command.startsWith("bonus-");
        const action = bonus ? command.slice(6) : command;
        response = await apiWrite(`${base}/${action}`, {
          expected_revision, cost: bonus ? "bonus_action" : "action",
        }, ["POST"]);
      } else if (command === "approach") {
        response = await apiWrite(`${base}/approach`, {
          expected_revision, target_entry_id: root.querySelector("[data-shared-approach-target]").value,
        }, ["POST"]);
      } else if (["grapple-release", "grapple-escape", "grapple-mode"].includes(command)) {
        response = await apiWrite(`${base}/${command}`, {
          expected_revision, target_entry_id: button.dataset.grappleTarget,
          ...(command === "grapple-escape" ? { skill: button.dataset.grappleSkill } : { holder_entry_id: button.dataset.grappleHolder }),
        }, ["POST"]);
      } else if (command === "contest-athletics" || command === "contest-acrobatics") {
        response = await apiWrite(`${base}/defense`, {
          expected_revision, use_reaction: false, contest_skill: command.slice("contest-".length),
        }, ["POST"]);
      } else if (["defend", "no-defense", "return-projectile"].includes(command)) {
        response = await apiWrite(`${base}/defense`, {
          expected_revision, use_reaction: command !== "no-defense",
          ...(command==="defend" && root.querySelector("[data-defense-slot]") ? {slot_level:Number(root.querySelector("[data-defense-slot]").value)} : {}),
          ...(command === "return-projectile" ? { target_entry_id: root.querySelector("[data-shared-projectile-return-target]").value } : {}),
        }, ["POST"]);
      } else if (command === "smite" || command === "no-smite") {
        response = await apiWrite(`${base}/smite`, {
          expected_revision, slot_level: command === "smite" ? Number(root.querySelector("[data-shared-smite-slot]").value) : null,
        }, ["POST"]);
      } else if (command === "turn" || command === "stand" || command === "dash" || command === "dodge" || command === "escape") {
        response = await apiWrite(`${base}/${command}`, { expected_revision }, ["POST"]);
      } else if (command === "start") {
        response = await apiWrite(`${base}/bootstrap`, {
          auto_invisible_surprise: Boolean(root.querySelector("[data-auto-surprise]")?.checked),
          surprised_entry_ids: Array.from(root.querySelectorAll("[data-shared-surprised]:checked"), (input) => input.value),
          roll_initiative: root.querySelector("[data-shared-roll-initiative]").checked,
        }, ["POST"]);
      } else if (command === "finish") {
        response = await apiWrite(base, { expected_revision, active: false }, ["PATCH"]);
      } else if (command === "add-bestiary") {
        const lookup = normalizeBestiaryLookupText(enemyName);
        const monsters = await loadBestiaryBridgeEntries({toast: false});
        const entry = safeArray(monsters).find((row) =>
          [row.name, row.title, row.en_name, getBestiaryEntryId(row)].some((value) => normalizeBestiaryLookupText(value) === lookup)
        );
        if (entry) {
          response = await apiWrite(`${base}/enemies`, buildSharedBestiaryEnemy(entry), ["POST"]);
        } else {
          error = "Карточка не найдена. Введи точное имя из бестиария.";
        }
      } else if (command === "add-enemy") {
        response = await apiWrite(`${base}/enemies`, {
          name: enemyName, hp_max: 10, ac: 12, initiative: -10,
          attacks: [{ name: "Удар", attack_type: "melee", reach_ft: 5, attack_bonus: 3, damage_dice: "1d6+1", damage_type: "bludgeoning" }],
        }, ["POST"]);
      } else if (["grant-item","pass-item","drop-item","pickup-item"].includes(command)) {
        const pack = table.sharedCombat.pack;
        const pick = field => root.querySelector(`[data-pack-${field}]`).value;
        const amount = pick(command==="grant-item"?"count":"amount");
        const body = command==="grant-item" ? {target_entry_id:pack.grant[pick("grant")].id,name:pick("name").trim(),use_id:root.querySelector('[data-use-source="grant"]').value||null}
          : command==="pickup-item" ? {operation:"pickup",instance_id:button.dataset.pile}
          : command==="drop-item" ? {operation:"drop",instance_id:pack.items[pick("item")].id}
          : {target_entry_id:pack.targets[pick("target")].id,instance_id:pack.items[pick("item")].id};
        response = await apiWrite(`${base}/pack`, {expected_revision,...body,quantity:amount===""?null:Number(amount)}, ["POST"]);
        if (response) showToast({"grant-item":"Предмет выдан","pass-item":"Предмет передан","drop-item":"Предмет на земле","pickup-item":"Предмет подобран"}[command]);
      } else if (command === "periodic") {
        const get=k=>root.querySelector(`[data-periodic-${k}]`).value;
        const remove=!!button.dataset.removeRule;
        const target_entry_id=table.sharedCombat.entries[remove?button.dataset.targetIndex:get("target")].entry_id;
        const body=remove?{remove,rule:button.dataset.removeRule}:{rule:get("rule"),phase:get("phase"),ticks:Number(get("ticks")),dc:get("rule")==="regen"||!get("dc")?null:Number(get("dc"))};
        response=await apiWrite(`${base}/periodic`,{expected_revision,target_entry_id,...body},["POST"]);
      } else if (command === "use-item") {
        const item=table.sharedCombat.pack.uses[button.dataset.useIndex];
        const target=item.targets[button.closest("[data-use-row]").querySelector("[data-use-target]").value];
        response=await apiWrite(`${base}/use-item`,{expected_revision,instance_id:item.id,target_entry_id:target.id},["POST"]);
      } else if (command === "loot-assign") {
        const enemy_id=table.sharedCombat.entries[root.querySelector("[data-loot-enemy]").value].entry_id;
        const name=root.querySelector("[data-enemy-item]").value.trim();
        const quantity=Number(root.querySelector("[data-enemy-count]").value);
        response=await apiWrite(`${base}/loot`,{expected_revision,enemy_id,method:"assign",name,quantity,use_id:root.querySelector('[data-use-source="enemy"]').value||null},["POST"]);
        if(response) showToast("Добыча добавлена");
      } else if (command === "loot-use") {
        const enemy_id=table.sharedCombat.loot_options[button.dataset.enemyIndex].id;
        const instance_id=button.dataset.pile;
        if(instance_id){
          const n=button.closest("[data-body-loot]").querySelector("[data-body-count]").value;
          response=await apiWrite(`${base}/pack`,{expected_revision,enemy_id,instance_id,operation:"pickup",quantity:n?Number(n):null},["POST"]);
        } else response=await apiWrite(`${base}/loot`,{expected_revision,enemy_id,method:"inspect"},["POST"]);
      } else if (command === "chest") {
        const cell = table.sharedCombat.chests[button.dataset.box].cell;
        const method = button.dataset.method;
        if (method==="pickup" || method==="drop") {
          const panel=button.closest("details");
          const count=panel.querySelector("[data-box-count]").value;
          const instance_id=method==="pickup"?button.dataset.pile:table.sharedCombat.pack.items[panel.querySelector("[data-box-item]").value].id;
          response=await apiWrite(`${base}/pack`,{expected_revision,chest:cell,operation:method,instance_id,quantity:count?Number(count):null},["POST"]);
        } else response=await apiWrite(`${base}/chest`,{expected_revision,cell,method},["POST"]);
      } else if (command === "door") {
        const {a,b} = table.sharedCombat.door_options[Number(button.dataset.doorIndex)];
        response = await apiWrite(`${base}/door`, {expected_revision,a,b,method:button.dataset.method}, ["POST"]);
      } else if (command === "disarm") {
        response = await apiWrite(`${base}/disarm`, {expected_revision,cell:button.dataset.cell.split(",").map(Number)}, ["POST"]);
      } else if (command === "climb") {
        ({ response, error } = await sendStep(base,expected_revision,button.dataset.climbDir,false,0,false,true));
      } else if (command === "follow-route") {
        const route = plannedRoute;
        table.sharedRouteRunning = true;
        let revision = expected_revision;
        try {
          for (const step of route.steps) {
            if (getActiveTable() !== table) break;
            const result = await sendStep(base, revision, step.direction, false, route.jumpCells || 0);
            if (!result.response) {
              error = result.error || "Маршрут остановлен. Состояние боя обновлено.";
              await refreshSharedCombat(table);
              break;
            }
            response = result.response;
            const next = response.table.combat;
            table.sharedCombat = next;
            revision = next.revision;
            const moved = next.entries[next.turn_index];
            if (next.trap_events?.length || next.movement_reaction || next.defense_choice || moved?.entry_id !== active.entry_id ||
                Math.abs(moved.scene_state.x - step.x * cellSize) > 1e-6 ||
                Math.abs(moved.scene_state.y - step.y * cellSize) > 1e-6) break;
          }
        } finally {
          table.sharedRouteRunning = false;
          clearRoute();
        }
      } else if (pending) {
        response = await apiWrite(`${base}/reaction`, { expected_revision, reaction_id: pending.id, choice: command }, ["POST"]);
      } else {
        const bonus_approach = command.startsWith("approach-");
        ({ response, error } = await sendStep(base, expected_revision, bonus_approach ? command.slice(9) : command, bonus_approach));
      }
      if (error || !response) {
        showToast(error || "Команда не принята. Состояние боя обновлено.");
        if (!response && command !== "follow-route") await refreshSharedCombat(table);
      }
      if (response && button.hasAttribute("data-shared-healing-submit")) table.sharedHealingAllocation = null;
      const updated = response?.table?.combat || response;
      if (updated && updated.revision > table.sharedCombat.revision) table.sharedCombat = updated;
      if (getActiveTable() === table) renderMasterRoom();
    });
  });
  scheduleSharedCombatPoll(root, table);
}

// Периодически читаем состояние общего боя, пока открыта активная сцена; не запускать параллельный запрос при выполняющемся маршруте.
function scheduleSharedCombatPoll(root, table) {
  sharedCombatPoll = window.setTimeout(async () => {
    sharedCombatPoll = null;
    if (getActiveTable() !== table || !root.querySelector("[data-master-shared-combat]") || !root.getClientRects().length) return;
    if (!table.sharedRouteRunning) await refreshSharedCombat(table);
    if (getActiveTable() === table && !sharedCombatPoll) scheduleSharedCombatPoll(root, table);
  }, 2000);
}

// Главное разветвление: если выбран общий стол, используем sharedCombat; иначе монтируем локальные этапы и обработчики.
export function renderMasterRoom() {
  const container = getSection("cabinet-masterroom");
  if (!container) return;
  ensureMasterRoomRuntimeStylePatch();
  ensureMasterRoomJournalStylePatch();
  ensureMasterRoomRecoveryStylePatch();
  ensureMasterRoomGameBoardEditorStylePatch();
  ensureMasterRoomVisionOverlayStylePatch();

  if (!MASTER_ROOM_STATE.loaded) {
    container.innerHTML = `<div class="master-runtime-shell"><div class="master-runtime-empty">Master Room загружается...</div></div>`;
    return;
  }

  clearTimeout(sharedCombatPoll);
  sharedCombatPoll = null;
  const activeTable = getActiveTable();
  if (activeTable?.sharedCombatId) {
    renderSharedCombat(container, activeTable);
    return;
  }
  if (activeTable) ensureCurrentUserInTable(activeTable);
  const canManage = canManageTable(activeTable);
  normalizeMasterActiveTab(activeTable, canManage);

  const combatTab = activeTable && MASTER_ROOM_STATE.activeTab === "combat" && canSeeMasterTab("combat", activeTable, canManage);
  const activeBattle = combatTab && isActiveBattleView(activeTable, canManage);
  const gameBoardMode = Boolean(combatTab && (activeBattle || MASTER_ROOM_STATE.ui.gameBoardOpen));
  const openPanels = Array.from(container.querySelectorAll("[data-battle-disclosure]"), (panel) => [panel.dataset.battleDisclosure, panel.open]);
  container.innerHTML = `
    <div class="master-runtime-shell ${gameBoardMode ? "is-game-board" : ""}" data-master-runtime="${MASTER_ROOM_VERSION}" data-master-stage="${escapeHtml(MASTER_ROOM_STATE.activeTab)}">
      ${activeTable && !activeBattle ? renderShellHeader(activeTable, canManage) : ""}
      ${activeTable && !activeBattle ? renderTableTabs(activeTable, canManage) : ""}
      ${activeTable && !gameBoardMode ? renderInlineQuickActions(activeTable, canManage) : ""}
      <div class="master-runtime-layout ${activeTable ? "" : "no-table"}">
        <main class="master-runtime-main">
          ${renderActiveStage(activeTable, canManage)}
        </main>
        ${activeTable && !gameBoardMode ? renderRightRail(activeTable, canManage) : ""}
      </div>
    </div>
  `;

  const restoredPanels = new Map(openPanels);
  container.querySelectorAll("[data-battle-disclosure]").forEach((panel) => {
    if (restoredPanels.has(panel.dataset.battleDisclosure)) panel.open = restoredPanels.get(panel.dataset.battleDisclosure);
  });
  bindMasterRoomActions();
  bindSceneView(container,activeTable ? getStorageKey()+":"+activeTable.id : null);
  bindCombatIfNeeded(activeTable, canManage);
}

function applyCombatDispositionPresentation(root, combat = {}) {
  if (!root) return;
  const entries = safeArray(combat?.entries);
  const byId = new Map(entries.map((entry) => [String(entry?.entry_id || ""), entry]));

  const applySide = (node, entry) => {
    if (!node || !entry) return;
    const disposition = normalizeCombatDisposition(entry);
    node.classList.remove("is-hostile", "is-ally", "is-neutral");
    node.classList.add(disposition === "hostile" ? "is-hostile" : disposition === "neutral" ? "is-neutral" : "is-ally");
    node.dataset.combatDisposition = disposition;
    node.setAttribute("aria-label", `${entry.name || "Участник"}: ${disposition === "hostile" ? "враг" : disposition === "neutral" ? "нейтральный" : "союзник"}`);
  };

  root.querySelectorAll("[data-combat-turn-index]").forEach((node) => {
    const index = Math.max(0, safeNumber(node.dataset.combatTurnIndex, 0));
    applySide(node, entries[index]);
  });

  root.querySelectorAll("[data-combat-entry]").forEach((node) => {
    applySide(node, byId.get(String(node.dataset.combatEntry || "")));
  });

  const currentIndex = Math.max(0, Math.min(entries.length ? entries.length - 1 : 0, safeNumber(combat?.turn_index, 0)));
  const current = entries[currentIndex] || null;
  applySide(root.querySelector(".combat-ref-turn-banner"), current);

  let targetId = String(
    MASTER_ROOM_STATE.ui.selectedCombatTargetId ||
    combat?.target_entry_id ||
    safeArray(combat?.log).find((item) => item?.target_entry_id)?.target_entry_id ||
    ""
  );
  let target = byId.get(targetId) || null;
  if (!target && current) {
    const currentHostile = normalizeCombatDisposition(current) === "hostile";
    target = entries.find((entry) => entry !== current && (normalizeCombatDisposition(entry) === "hostile") !== currentHostile) || null;
  }
  applySide(root.querySelector(".combat-ref-target-card"), target);

  // Старый combat.js рисует зелёный HP inline-стилем. Класс принадлежности на
  // контейнере и CSS ниже намеренно имеют !important, чтобы враг был красным во
  // всех представлениях: инициатива, текущий ход, цель и список участников.
  root.querySelectorAll(".is-hostile .combat-ref-hp-meter").forEach((meter) => {
    meter.dataset.hpSide = "hostile";
  });
}

function bindCombatIfNeeded(table, canManage) {
  if (!table || MASTER_ROOM_STATE.activeTab !== "combat") return;
  const root = getSection("cabinet-masterroom")?.querySelector(".combat-ref");
  bindCombatModule(root, {
    // combat.js вызывает несколько callbacks подряд и не ждёт Promise. Сериализация
    // не даёт HP, концентрации, ресурсу и журналу перетирать состояние друг друга.
    onNextTurn: (payload) => enqueueMasterCombatMutation(() => {
      if (table.combat.reaction_queue?.status !== "waiting") return advanceTurn(table, payload);
    }),
    onMovementReaction: (choice) => enqueueMasterCombatMutation(() => resolveMovementReaction(table, choice)),
    onFocusTurn: ({ turnIndex }) => enqueueMasterCombatMutation(() => setTurn(table, turnIndex)),
    onRoll: (payload) => enqueueMasterCombatMutation(() => addCombatRoll(table, payload)),
    onDamage: (payload = {}) => {
      // Подтверждённая атака/заклинание содержит damageType. Такой урон применяется
      // один раз из итогового onRoll вместе с ячейкой, эффектами и журналом.
      if (Object.prototype.hasOwnProperty.call(payload, "damageType")) return Promise.resolve({ deferred: true });
      return enqueueMasterCombatMutation(() => patchCombatHp(
        table,
        payload.entryId,
        -Math.abs(safeNumber(payload.delta, 0)),
        "damage",
        { damageType: "", skipConfirm: false, source: payload.source || "combat" },
      ));
    },
    onHeal: (payload = {}) => enqueueMasterCombatMutation(() => patchCombatHp(
      table,
      payload.entryId,
      Math.abs(safeNumber(payload.delta, 0)),
      "heal",
      { skipConfirm: Boolean(payload.confirmed), source: payload.source || "combat" },
    )),
    onConcentrationCheck: (payload = {}) => {
      // Проверки, вызванные уроном подтверждённого действия, применяются после HP в
      // общей транзакции onRoll. Ручная проверка остаётся отдельным действием.
      if (payload.source && safeNumber(payload.damage, 0) > 0) return Promise.resolve({ deferred: true });
      return enqueueMasterCombatMutation(() => handleMasterConcentrationCheck(table, payload));
    },
    onSpendTurnResource: (payload = {}) => {
      // Для заклинания ресурс расходуется только после успешной проверки ячейки.
      if (["spell", "attack", "multiattack"].includes(displayText(payload.actionType, "").toLowerCase())) return Promise.resolve({ deferred: true });
      return enqueueMasterCombatMutation(() => spendCombatTurnResource(table, payload));
    },
    onSaveCombatant: ({ entryId, patch }) => enqueueMasterCombatMutation(() => patchCombatEntry(table, entryId, patch)),
    onRemoveEntry: ({ entryId }) => enqueueMasterCombatMutation(() => removeCombatEntry(table, entryId)),
    onLogFilter: ({ filter }) => {
      MASTER_ROOM_STATE.ui.combatLogFilter = filter || "all";
      writeUiState();
      renderMasterRoom();
    },
    onToggleSecondary: () => {
      MASTER_ROOM_STATE.ui.combatHideSecondary = !MASTER_ROOM_STATE.ui.combatHideSecondary;
      writeUiState();
      renderMasterRoom();
    },
  });
  applyCombatDispositionPresentation(root, table.combat);
}


// ROUND 55 — MONSTER TURN RUNTIME
// combat.js v21 умеет исполнять действия и отправлять расход ресурса, но именно
// Master Room владеет инициативой. Поэтому автоматическая перезарядка, возврат
// легендарных очков и окно действия логова должны жить здесь.

function isMasterBestiaryMonster(entry = {}) {
  return Boolean(
    inferCombatEntityKind(entry) === "enemy"
    && (
      entry.bestiary_id
      || entry.bestiary_compiled
      || entry.bestiary_summary
      || safeArray(entry.monster_resources).length
    )
  );
}

function normalizeMasterMonsterResource(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const kind = displayText(source.kind || source.type, "unlimited");
  const maxRaw = Number(source.max ?? source.total);
  const max = Number.isFinite(maxRaw) ? Math.max(0, maxRaw) : null;
  const currentRaw = Number(source.current ?? source.remaining);
  const current = max === null
    ? (Number.isFinite(currentRaw) ? Math.max(0, currentRaw) : null)
    : Math.max(0, Math.min(max, Number.isFinite(currentRaw) ? currentRaw : max));
  return {
    ...cloneCombatProfileValue(source, {}),
    id: displayText(source.id || source.resource_id, `monster-resource-${index + 1}`),
    name: displayText(source.name || source.label, `Ресурс ${index + 1}`),
    kind,
    current,
    max,
    ready: source.ready !== undefined ? Boolean(source.ready) : kind === "recharge" ? current !== 0 : true,
    recharge_min: Math.max(1, safeNumber(source.recharge_min, 6)),
    recharge_max: Math.max(1, safeNumber(source.recharge_max, source.recharge_min || 6)),
    recharge_roll: displayText(source.recharge_roll, "1d6"),
    reset: displayText(source.reset, "none"),
    action_id: displayText(source.action_id, ""),
  };
}

function getMasterMonsterResources(entry = {}) {
  const raw = safeArray(entry.monster_resources).length
    ? safeArray(entry.monster_resources)
    : safeArray(entry.bestiary_compiled?.resources || entry.bestiary_summary?.resources);
  return raw.map(normalizeMasterMonsterResource);
}

function setMasterMonsterResources(entry = {}, resources = []) {
  const normalized = safeArray(resources).map(normalizeMasterMonsterResource);
  const byId = Object.fromEntries(normalized.map((resource) => [resource.id, resource]));
  entry.monster_resources = cloneCombatProfileValue(normalized, []);
  entry.monster_resources_by_id = cloneCombatProfileValue(byId, {});
  entry.legendary_action_points = cloneCombatProfileValue(byId["legendary-action-points"] || null, null);
  if (entry.bestiary_compiled && typeof entry.bestiary_compiled === "object") {
    entry.bestiary_compiled.resources = cloneCombatProfileValue(normalized, []);
  }
  if (entry.bestiary_summary && typeof entry.bestiary_summary === "object") {
    entry.bestiary_summary.resources = cloneCombatProfileValue(normalized, []);
    if (entry.bestiary_summary.compiled && typeof entry.bestiary_summary.compiled === "object") {
      entry.bestiary_summary.compiled.resources = cloneCombatProfileValue(normalized, []);
    }
  }
  return normalized;
}

function appendMasterMonsterRuntimeLog(table, entry = {}, payload = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const createdAt = new Date().toISOString();
  const logEntry = {
    id: makeId("log"),
    event_type: displayText(payload.event_type, "system"),
    entry_id: displayText(entry.entry_id, ""),
    target_entry_id: "",
    actor_name: displayText(entry.name, "Монстр"),
    target_name: "",
    reason: displayText(payload.reason || payload.title, "Ресурс монстра"),
    summary: displayText(payload.summary, ""),
    dice: displayText(payload.dice, ""),
    modifier: 0,
    roll_total: payload.total ?? null,
    total: payload.total ?? null,
    damage: 0,
    damage_type: "",
    outcome: displayText(payload.outcome, ""),
    turn_resource: "none",
    round: Math.max(1, safeNumber(table.combat.round, 1)),
    scope: "public",
    created_at: createdAt,
  };
  table.combat.log = [logEntry, ...safeArray(table.combat.log)].slice(0, 160);
  emitMasterEvent({
    type: logEntry.event_type === "roll" ? "roll" : "combat",
    title: logEntry.reason,
    description: logEntry.summary,
    actor: logEntry.actor_name,
    entry_id: logEntry.entry_id,
    round: logEntry.round,
    combat_type: payload.combat_type || "monster_resource",
    outcome: logEntry.outcome,
    scope: "public",
  });
  return logEntry;
}

function resetMasterMonsterRoundResources(table) {
  safeArray(table?.combat?.entries).forEach((entry) => {
    if (!isMasterBestiaryMonster(entry) || isDeadEnemyCombatEntry(entry)) return;
    const resources = getMasterMonsterResources(entry);
    let changed = false;
    resources.forEach((resource, index) => {
      if (resource.kind !== "lair_action" && resource.reset !== "round") return;
      const max = resource.max === null ? 1 : Math.max(0, safeNumber(resource.max, 1));
      resources[index] = { ...resource, current: max, ready: max > 0 };
      changed = true;
    });
    if (changed) setMasterMonsterResources(entry, resources);
  });
}

function beginMasterMonsterTurn(table, entry = {}, options = {}) {
  if (!isMasterBestiaryMonster(entry) || isDeadEnemyCombatEntry(entry)) return { recharge_rolls: [], reset: [] };
  const resources = getMasterMonsterResources(entry);
  const rechargeRolls = [];
  const reset = [];
  let changed = false;

  resources.forEach((resource, index) => {
    if (resource.kind === "recharge") {
      const unavailable = resource.ready === false || safeNumber(resource.current, 0) <= 0;
      if (!unavailable) return;
      const roll = rollDie(6);
      const success = roll >= resource.recharge_min && roll <= resource.recharge_max;
      const max = resource.max === null ? 1 : Math.max(1, safeNumber(resource.max, 1));
      resources[index] = { ...resource, current: success ? max : 0, ready: success, last_recharge_roll: roll };
      rechargeRolls.push({ resource: resources[index], roll, success });
      changed = true;
      return;
    }

    if (resource.reset === "turn_start" || resource.kind === "legendary_points" || resource.kind === "sequence") {
      const max = resource.max === null ? 1 : Math.max(0, safeNumber(resource.max, 1));
      if (safeNumber(resource.current, 0) !== max || resource.ready === false) {
        resources[index] = { ...resource, current: max, ready: max > 0 };
        reset.push(resources[index]);
        changed = true;
      }
    }
  });

  if (changed) setMasterMonsterResources(entry, resources);
  if (!options.silent) {
    rechargeRolls.forEach(({ resource, roll, success }) => {
      appendMasterMonsterRuntimeLog(table, entry, {
        event_type: "roll",
        reason: "Автоматическая перезарядка",
        summary: `${resource.name}: d6 = ${roll}; нужно ${resource.recharge_min}${resource.recharge_max !== resource.recharge_min ? `–${resource.recharge_max}` : ""}. ${success ? "Способность снова готова." : "Способность остаётся недоступной."}`,
        dice: "1d6",
        total: roll,
        outcome: success ? "восстановлено" : "не восстановлено",
        combat_type: "recharge",
      });
    });
    const legendary = reset.find((resource) => resource.kind === "legendary_points");
    if (legendary) {
      appendMasterMonsterRuntimeLog(table, entry, {
        reason: "Легендарные действия восстановлены",
        summary: `${legendary.name}: ${legendary.current}/${legendary.max}`,
        outcome: "восстановлено",
        combat_type: "legendary_reset",
      });
    }
  }
  return { recharge_rolls: rechargeRolls, reset };
}

function getMasterLairOwners(table, round = null) {
  const currentRound = Math.max(1, safeNumber(round ?? table?.combat?.round, 1));
  const runtime = table?.combat?.lair_runtime && typeof table.combat.lair_runtime === "object" ? table.combat.lair_runtime : {};
  const usedByEntry = runtime.used_by_entry && typeof runtime.used_by_entry === "object" ? runtime.used_by_entry : {};
  return safeArray(table?.combat?.entries).filter((entry) => {
    if (!isMasterBestiaryMonster(entry) || isDeadEnemyCombatEntry(entry)) return false;
    if (!safeArray(entry.lair_actions || entry.bestiary_summary?.lair_actions || entry.bestiary_compiled?.sections?.lair_actions).length) return false;
    if (safeNumber(usedByEntry[entry.entry_id], 0) === currentRound) return false;
    const resource = getMasterMonsterResources(entry).find((item) => item.kind === "lair_action" || item.id === "lair-action-turn");
    return !resource || resource.current === null || safeNumber(resource.current, 0) > 0;
  });
}

function enterMasterLairWindow(table, owners = [], resume = {}) {
  const queue = safeArray(owners).map((entry) => displayText(entry.entry_id, "")).filter(Boolean);
  if (!queue.length) return false;
  const ownerId = queue.shift();
  const entries = safeArray(table.combat.entries);
  const ownerIndex = entries.findIndex((entry) => String(entry.entry_id) === String(ownerId));
  if (ownerIndex < 0) return false;
  const owner = entries[ownerIndex];
  const runtime = table.combat.lair_runtime && typeof table.combat.lair_runtime === "object" ? table.combat.lair_runtime : {};
  const usedByEntry = runtime.used_by_entry && typeof runtime.used_by_entry === "object" ? { ...runtime.used_by_entry } : {};
  const round = Math.max(1, safeNumber(resume.round ?? table.combat.round, 1));
  usedByEntry[ownerId] = round;
  table.combat.lair_runtime = {
    ...runtime,
    used_by_entry: usedByEntry,
    pending: {
      owner_entry_id: ownerId,
      owner_turn_resources: cloneCombatProfileValue(owner.turn_resources, {}),
      owner_turn_flags: cloneCombatProfileValue(owner.turn_flags, {}),
      remaining_owner_ids: queue,
      resume_entry_id: displayText(resume.resume_entry_id, ""),
      resume_index: Math.max(0, safeNumber(resume.resume_index, 0)),
      resume_round_delta: Math.max(0, safeNumber(resume.resume_round_delta, 0)),
      round,
    },
  };
  table.combat.turn_index = ownerIndex;
  owner.turn_resources = {
    ...makeDefaultTurnResources(0),
    action_available: false,
    bonus_action_available: false,
    reaction_available: false,
    free_action_available: false,
    object_interaction_available: false,
    movement_total: 0,
    movement_used: 0,
    movement_remaining: 0,
    lair_action_window: true,
  };
  owner.turn_flags = { ...owner.turn_flags, lair_action_window: true };
  emitMasterEvent({
    type: "combat",
    title: "Инициатива 20 — действие логова",
    description: `${owner.name || "Монстр"}: выбери действие логова в GM-инструментах или нажми «Завершить ход», чтобы пропустить окно.`,
    actor: owner.name || "Монстр",
    entry_id: owner.entry_id,
    round,
    combat_type: "lair_action",
    scope: "public",
  });
  return true;
}

function shouldOpenMasterLairWindow(leavingEntry = {}, nextEntry = {}, wrapped = false) {
  const leavingInitiative = safeNumber(leavingEntry?.initiative, -999);
  const nextInitiative = safeNumber(nextEntry?.initiative, -999);
  if (wrapped) return leavingInitiative > 20;
  return leavingInitiative >= 20 && nextInitiative < 20;
}

function restoreMasterLairOwner(table, pending = {}) {
  const owner = safeArray(table?.combat?.entries).find((entry) => String(entry.entry_id) === String(pending.owner_entry_id));
  if (!owner) return;
  owner.turn_resources = cloneCombatProfileValue(pending.owner_turn_resources, owner.turn_resources || {});
  owner.turn_flags = cloneCombatProfileValue(pending.owner_turn_flags, {});
}

async function resumeAfterMasterLairWindow(table, payload = {}) {
  const runtime = table.combat.lair_runtime && typeof table.combat.lair_runtime === "object" ? table.combat.lair_runtime : {};
  const pending = runtime.pending && typeof runtime.pending === "object" ? runtime.pending : null;
  if (!pending) return null;
  restoreMasterLairOwner(table, pending);

  const remainingOwners = safeArray(pending.remaining_owner_ids)
    .map((id) => safeArray(table.combat.entries).find((entry) => String(entry.entry_id) === String(id)))
    .filter(Boolean);
  if (remainingOwners.length) {
    const entered = enterMasterLairWindow(table, remainingOwners, pending);
    if (entered) {
      if (!payload.deferPersist) await persistMasterRoom();
      if (!payload.suppressRender) renderMasterRoom();
      return { ok: true, lair_window: true, round: table.combat.round };
    }
  }

  table.combat.lair_runtime = { ...runtime, pending: null };
  const roundDelta = Math.max(0, safeNumber(pending.resume_round_delta, 0));
  if (roundDelta > 0) {
    table.combat.round = Math.max(1, safeNumber(table.combat.round, 1) + roundDelta);
    resetMasterMonsterRoundResources(table);
    emitMasterEvent({ type: "combat", title: "Новый раунд", description: `Раунд ${table.combat.round}`, combat_type: "round" });
  }
  const entries = safeArray(table.combat.entries);
  let resumeIndex = entries.findIndex((entry) => String(entry.entry_id) === String(pending.resume_entry_id));
  if (resumeIndex < 0) resumeIndex = Math.max(0, Math.min(entries.length - 1, safeNumber(pending.resume_index, 0)));
  table.combat.turn_index = resumeIndex;
  const current = entries[resumeIndex] || null;
  if (current) {
    resetCombatEntryTurnResources(current);
    beginMasterMonsterTurn(table, current);
  }
  emitMasterEvent({ type: "combat", title: "Следующий ход", description: current?.name || "", combat_type: "turn" });
  if (!payload.deferPersist) await persistMasterRoom();
  if (!payload.suppressRender) renderMasterRoom();
  return { ok: true, turn_index: table.combat.turn_index, round: table.combat.round, resumed_from_lair: true };
}

async function advanceTurn(table, payload = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const resumed = await resumeAfterMasterLairWindow(table, payload);
  if (resumed) return resumed;

  const entries = safeArray(table.combat.entries);
  if (!entries.length) {
    if (!payload.deferPersist) await persistMasterRoom();
    if (!payload.suppressRender) renderMasterRoom();
    return { ok: false, reason: "no_entries" };
  }

  const count = entries.length;
  const currentIndex = Math.max(0, Math.min(count - 1, safeNumber(table.combat.turn_index, 0)));
  const leavingEntry = entries[currentIndex] || null;
  tickMasterCombatEffectsForEntry(table, leavingEntry);
  let nextIndex = Number.isFinite(Number(payload.nextIndex)) ? safeNumber(payload.nextIndex, currentIndex + 1) : currentIndex + 1;
  let roundDelta = Math.max(0, safeNumber(payload.roundDelta, 0));
  const skipped = new Set(safeArray(payload.skippedIds));

  if (!Number.isFinite(nextIndex) || nextIndex < 0) nextIndex = currentIndex + 1;
  let guard = 0;
  while (guard < count) {
    if (nextIndex >= count) {
      nextIndex = 0;
      roundDelta += 1;
    }
    const candidate = entries[nextIndex];
    if (isEligibleCombatTurn(candidate)) break;
    if (candidate?.entry_id) skipped.add(String(candidate.entry_id));
    nextIndex += 1;
    guard += 1;
  }

  if (guard >= count && !isEligibleCombatTurn(entries[nextIndex])) {
    table.combat.active = false;
    emitMasterEvent({ type: "combat", title: "Бой завершён", description: "Не осталось активных врагов/ходов", combat_type: "end" });
  } else {
    const candidate = entries[nextIndex] || null;

    // Если весь порядок инициативы выше 20, окно логова текущего раунда должно
    // произойти перед переносом на следующий раунд, а не исчезнуть при wrap.
    if (roundDelta > 0 && shouldOpenMasterLairWindow(leavingEntry, candidate, true)) {
      const owners = getMasterLairOwners(table, table.combat.round);
      if (owners.length && enterMasterLairWindow(table, owners, {
        resume_entry_id: candidate?.entry_id || "",
        resume_index: nextIndex,
        resume_round_delta: roundDelta,
        round: table.combat.round,
      })) {
        if (!payload.deferPersist) await persistMasterRoom();
        if (!payload.suppressRender) renderMasterRoom();
        return { ok: true, lair_window: true, round: table.combat.round };
      }
    }

    if (roundDelta > 0) {
      table.combat.round = Math.max(1, safeNumber(table.combat.round, 1) + roundDelta);
      resetMasterMonsterRoundResources(table);
      emitMasterEvent({ type: "combat", title: "Новый раунд", description: `Раунд ${table.combat.round}`, combat_type: "round" });
    }

    // Обычное пересечение инициативы 20. На новом раунде с первым участником
    // ниже 20 окно открывается до его хода.
    const crossesTwenty = roundDelta > 0
      ? safeNumber(candidate?.initiative, -999) < 20
      : shouldOpenMasterLairWindow(leavingEntry, candidate, false);
    if (crossesTwenty) {
      const owners = getMasterLairOwners(table, table.combat.round);
      if (owners.length && enterMasterLairWindow(table, owners, {
        resume_entry_id: candidate?.entry_id || "",
        resume_index: nextIndex,
        resume_round_delta: 0,
        round: table.combat.round,
      })) {
        if (!payload.deferPersist) await persistMasterRoom();
        if (!payload.suppressRender) renderMasterRoom();
        return { ok: true, lair_window: true, round: table.combat.round };
      }
    }

    table.combat.turn_index = Math.max(0, Math.min(count - 1, nextIndex));
    const current = table.combat.entries[table.combat.turn_index];
    if (current) {
      resetCombatEntryTurnResources(current);
      beginMasterMonsterTurn(table, current);
    }
    const skippedText = skipped.size ? `; пропущено: ${Array.from(skipped).length}` : "";
    emitMasterEvent({ type: "combat", title: "Следующий ход", description: `${current?.name || ""}${skippedText}`, combat_type: "turn" });
  }

  if (!payload.deferPersist) await persistMasterRoom();
  if (!payload.suppressRender) renderMasterRoom();
  return { ok: true, turn_index: table.combat.turn_index, round: table.combat.round };
}

async function setTurn(table, turnIndex) {
  table.combat = normalizeCombat(table.combat, table);
  const entries = safeArray(table.combat.entries);
  if (!entries.length) return;
  const previousIndex = Math.max(0, Math.min(entries.length - 1, safeNumber(table.combat.turn_index, 0)));
  const nextIndex = Math.max(0, Math.min(entries.length - 1, safeNumber(turnIndex, 0)));

  if (previousIndex !== nextIndex) {
    tickMasterCombatEffectsForEntry(table, entries[previousIndex] || null);
    table.combat.turn_index = nextIndex;
    resetCombatEntryTurnResources(entries[nextIndex]);
    beginMasterMonsterTurn(table, entries[nextIndex]);
    emitMasterEvent({
      type: "combat",
      title: "Ход выбран вручную",
      description: entries[nextIndex]?.name || "Участник",
      combat_type: "turn",
      scope: "public",
    });
  }

  await persistMasterRoom();
  renderMasterRoom();
}

function getMasterTurnResourceAvailability(entry = {}, resourceValue = "none", amountValue = 1) {
  const resource = displayText(resourceValue, "none");
  const amount = Math.max(0, safeNumber(amountValue, 1));
  const turn = normalizeMasterTurnResources(entry, entry.speed);
  if (!resource || resource === "none") return { ok: true, resource, turn };
  if (resource === "movement") {
    const remaining = Math.max(0, safeNumber(turn.movement_remaining, 0));
    return { ok: remaining >= amount, resource, turn, remaining, required: amount };
  }
  const fieldMap = {
    action: "action_available",
    bonus_action: "bonus_action_available",
    reaction: "reaction_available",
    free_action: "free_action_available",
    object_interaction: "object_interaction_available",
  };
  const field = fieldMap[resource];
  if (!field) return { ok: true, resource, turn };
  return { ok: Boolean(turn[field]), resource, turn, field };
}

function getMasterTurnResourceLabel(resource = "none") {
  return ({
    action: "основное действие",
    bonus_action: "бонусное действие",
    reaction: "реакция",
    free_action: "свободное действие",
    object_interaction: "взаимодействие с предметом",
    movement: "движение",
  })[resource] || "ресурс хода";
}

async function spendCombatTurnResource(table, payload = {}, options = {}) {
  // В атомарной транзакции addCombatRoll текущая запись уже нормализована.
  // Повторная normalizeCombat создала бы новый объект и оставила бы caller со stale-reference.
  if (!options.skipNormalize) table.combat = normalizeCombat(table.combat, table);
  const entry = table.combat.entries.find((item) => String(item.entry_id) === String(payload.entryId || payload.entry_id || ""));
  if (!entry) return { ok: false, reason: "entry_not_found" };

  const resource = displayText(payload.resource, "none");
  const amount = Math.max(0, safeNumber(payload.amount, 1));
  const availability = getMasterTurnResourceAvailability(entry, resource, amount);
  if (!availability.ok) {
    return {
      ok: false,
      reason: "resource_unavailable",
      resource,
      message: `${getMasterTurnResourceLabel(resource)} уже недоступно`,
    };
  }

  const turn = availability.turn;
  if (resource === "movement") {
    const cost = amount || 0;
    turn.movement_used = Math.max(0, safeNumber(turn.movement_used, 0) + cost);
    turn.movement_remaining = Math.max(0, safeNumber(turn.movement_total, entry.speed) - turn.movement_used);
  } else if (resource === "action") {
    turn.action_available = false;
  } else if (resource === "bonus_action") {
    turn.bonus_action_available = false;
  } else if (resource === "reaction") {
    turn.reaction_available = false;
  } else if (resource === "free_action") {
    turn.free_action_available = false;
  } else if (resource === "object_interaction") {
    turn.object_interaction_available = false;
  }

  entry.turn_resources = turn;
  // Само действие пишет боевой лог. Здесь меняется только state ресурса.
  if (!options.deferPersist) await persistMasterRoom();
  if (!options.suppressRender && options.render) renderMasterRoom();
  return { ok: true, resource, entry_id: entry.entry_id, turn };
}

function getMovementThreats(combat, mover, destination) {
  if (mover.turn_flags?.disengaged) return [];
  const side = normalizeCombatDisposition(mover);
  return combat.entries.flatMap((owner) => {
    const ownerSide = normalizeCombatDisposition(owner);
    if (ownerSide === side || ownerSide === "neutral" || side === "neutral" || owner.hp_current <= 0 ||
        !normalizeMasterTurnResources(owner, owner.speed).reaction_available ||
        getCombatConditionKeys(owner).some((key) => ["incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"].includes(key))) return [];
    const option = findOpportunityAttack(combat, owner, mover, destination);
    return option ? [{ owner, option }] : [];
  });
}

function previewMovementThreats(combat, mover, start, direction, distance) {
  const scene = combat.scene;
  const step = getSceneGridSize(scene);
  const delta = getMovementDelta(direction, step);
  const names = new Set();
  let from = start;
  for (let remaining = distance; remaining > 0; remaining -= step) {
    const to = snapScenePosition({ ...from, x: from.x + delta.x, y: from.y + delta.y, z: from.z + delta.z }, scene);
    if (to.x === from.x && to.y === from.y && to.z === from.z) break;
    if (findCombatSceneCollision(combat.entries, mover, to, scene)) break;
    for (const { owner } of getMovementThreats(combat, { ...mover, scene_state: from }, to)) names.add(owner.name);
    from = to;
  }
  return [...names];
}

function canDecideMovementReaction(table, queue) {
  const ownerId = queue?.candidates?.[queue.cursor]?.owner_entry_id;
  const owner = safeArray(table.combat?.entries).find((entry) => entry.entry_id === ownerId);
  return canControlCombatEntry(table, owner, canManageTable(table));
}

async function resolveMovementReaction(table, choice) {
  const queue = table.combat.reaction_queue;
  if (queue?.status !== "waiting" || queue.id !== choice.queueId || queue.cursor !== choice.cursor) return;
  const move = queue.pending_action;
  const mover = getCurrentCombatEntry(table.combat);
  if (!mover || mover.entry_id !== move.entryId) return;
  if (choice.action === "reaction-cancel-move") {
    if (!canControlCombatEntry(table, mover, canManageTable(table))) return;
    table.combat.reaction_queue = null;
    await persistMasterRoom();
    renderMasterRoom();
    return;
  }
  if (!canDecideMovementReaction(table, queue)) return;
  const candidate = queue.candidates[queue.cursor];
  const preview = buildMovementPreview(table, { ...move, distance: move.step });
  const threat = preview?.ok && getMovementThreats(table.combat, mover, preview.to).find(({ owner }) => owner.entry_id === candidate.owner_entry_id);
  queue.cursor += 1;
  if (queue.cursor >= queue.candidates.length) queue.status = "resolved";
  if (choice.action === "reaction-use" && threat) {
    await addCombatRoll(table, rollOpportunityAttack(threat.owner, mover, threat.option));
  } else {
    emitMasterEvent({ type: "combat", combat_type: "reaction", title: "Реакция пропущена",
      description: candidate.owner_name, actor: candidate.owner_name });
  }
  const current = getCurrentCombatEntry(table.combat);
  if (!current || current.hp_current <= 0 || getMovementRuleState(current, table.combat.scene).hardStop) {
    table.combat.reaction_queue = null;
    await persistMasterRoom();
    renderMasterRoom();
    return;
  }
  if (queue.cursor < queue.candidates.length) {
    await persistMasterRoom();
    renderMasterRoom();
    return;
  }
  table.combat.reaction_queue = null;
  await moveCombatToken(table, move, { resolvedStep: true });
}

async function moveCombatToken(table, payload = {}, { resolvedStep = false } = {}) {
  const combat = table.combat = normalizeCombat(table.combat, table);
  const mover = getCurrentCombatEntry(combat);
  const canManage = canManageTable(table);
  if (combat.reaction_queue?.status === "waiting" || !mover ||
      mover.entry_id !== payload.entryId || !canControlCombatEntry(table, mover, canManage)) return;
  if (payload.freeMove && canManage) {
    await applyCombatMovementStep(table, payload);
  } else {
    const step = getSceneGridSize(combat.scene);
    const distance = snapMovementDistance(payload.distance, combat.scene);
    for (let remaining = distance; remaining > 0; remaining -= step) {
      const current = getCurrentCombatEntry(table.combat);
      if (!current || current.hp_current <= 0) break;
      const preview = buildMovementPreview(table, { ...payload, distance: step, freeMove: false });
      if (!preview?.ok) {
        if (preview) showToast(preview.message);
        break;
      }
      const threats = resolvedStep ? [] : getMovementThreats(table.combat, current, preview.to);
      resolvedStep = false;
      if (threats.length) {
        table.combat.reaction_queue = {
          id: makeId("opportunity"), status: "waiting", cursor: 0, trigger: { type: "on_move" },
          pending_action: { kind: "movement", entryId: current.entry_id, direction: payload.direction, distance: remaining, step },
          candidates: threats.map(({ owner, option }) => ({
            owner_entry_id: owner.entry_id, owner_name: owner.name,
            reaction: { name: "Атака по возможности", description: option.attack.name },
          })),
        };
        break;
      }
      await applyCombatMovementStep(table, { ...payload, distance: step, freeMove: false });
    }
  }
  await persistMasterRoom();
  renderMasterRoom();
}

async function applyCombatMovementStep(table, payload) {
  table.combat = normalizeCombat(table.combat, table);
  const scene = normalizeCombatScene(table.combat.scene, table);
  const entries = safeArray(table.combat.entries);
  const fallbackEntry = getCurrentCombatEntry(table.combat);
  const entry = entries.find((item) => String(item.entry_id) === String(payload.entryId || payload.entry_id || "")) || fallbackEntry;
  if (!entry) return;
  if (!isEligibleCombatTurn(entry)) return showToast("Этот участник не может двигаться: он выбыл или без активного хода");

  const requestedDistance = Math.max(1, safeNumber(payload.distance, scene.grid_size_ft || 5));
  const rawDistance = snapMovementDistance(requestedDistance, scene);
  const direction = displayText(payload.direction, "e").toLowerCase();
  const rule = getMovementRuleState(entry, scene);
  const freeMove = Boolean(payload.freeMove || payload.free_move);
  const cost = getMovementCost(rawDistance, rule, direction);

  if (!freeMove) {
    if (rule.hardStop) return showToast(rule.reasons[0] || "Движение заблокировано состоянием");
    if (cost > rule.movementRemaining) return showToast(`Не хватает движения: нужно ${cost} фт., осталось ${rule.movementRemaining} фт.`);
  }

  const delta = getMovementDelta(direction, rawDistance);
  const token = snapScenePosition(normalizeCombatSceneToken(entry, 0, entry.type), scene);
  const from = { x: token.x, y: token.y, z: token.z || 0 };
  const destination = snapScenePosition({
    ...token,
    x: safeNumber(token.x, 0) + delta.x,
    y: safeNumber(token.y, 0) + delta.y,
    z: safeNumber(token.z, 0) + delta.z,
  }, scene);
  if (direction !== "up" && direction !== "down" && destination.x === from.x && destination.y === from.y) {
    return showToast("Дальше край карты: токен остаётся в текущей клетке");
  }
  const collision = findCombatSceneCollision(entries, entry, destination, scene);
  if (collision) return showToast(`Клетка занята: ${collision.name || "другой участник"}`);

  entry.scene_state = destination;

  if (!freeMove && cost > 0) {
    const turn = normalizeMasterTurnResources(entry, entry.speed);
    turn.movement_used = Math.max(0, safeNumber(turn.movement_used, 0) + cost);
    turn.movement_remaining = Math.max(0, safeNumber(turn.movement_total, entry.speed) - turn.movement_used);
    entry.turn_resources = turn;
  }

  const toText = `X${Math.round(destination.x)} Y${Math.round(destination.y)} Z${Math.round(destination.z || 0)}`;
  const fromText = `X${Math.round(from.x)} Y${Math.round(from.y)} Z${Math.round(from.z || 0)}`;
  const ruleText = freeMove ? "без траты движения" : `стоимость ${cost} фт.${rule.costMultiplier > 1 ? " (трудная местность)" : ""}`;
  emitMasterEvent({
    type: "combat",
    title: "Движение",
    description: `${entry.name || "Участник"}: ${movementDirectionLabel(direction)} ${rawDistance} фт. • ${fromText} → ${toText} • ${ruleText}`,
    actor: entry.name || "Участник",
    combat_type: "move",
    scope: destination.visible_to_players ? "public" : "gm",
  });


}

async function applyCombatMovementManeuver(table, payload = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const scene = normalizeCombatScene(table.combat.scene, table);
  const entries = safeArray(table.combat.entries);
  const entry = entries.find((item) => String(item.entry_id) === String(payload.entryId || payload.entry_id || "")) || getCurrentCombatEntry(table.combat);
  if (!entry) return;
  if (!isEligibleCombatTurn(entry)) return showToast("Участник выбыл и не может делать манёвр");

  const maneuver = displayText(payload.maneuver, "").toLowerCase();
  const rule = getMovementRuleState(entry, scene);
  let turn = normalizeMasterTurnResources(entry, entry.speed);
  const flags = entry.turn_flags && typeof entry.turn_flags === "object" ? { ...entry.turn_flags } : {};
  let title = "Манёвр";
  let description = "";

  if (maneuver === "dash_action" || maneuver === "dash_bonus") {
    const bonusMovement = getBonusMovementOptions(entry);
    if (maneuver === "dash_bonus" && !bonusMovement.dash) return showToast("У существа нет особенности для Рывка бонусным действием");
    const resource = maneuver === "dash_bonus" ? "bonus_action" : "action";
    const spent = spendMovementActionResource(turn, resource);
    if (!spent.ok) return showToast(spent.message);
    turn = spent.turn;
    const add = Math.max(0, rule.effectiveSpeed || rule.baseSpeed || safeNumber(entry.speed, 30));
    turn.movement_total = Math.max(0, safeNumber(turn.movement_total, entry.speed) + add);
    turn.movement_remaining = Math.max(0, safeNumber(turn.movement_remaining, 0) + add);
    flags.dashed = safeNumber(flags.dashed, 0) + 1;
    title = "Рывок";
    description = `${entry.name || "Участник"}: +${add} фт. движения (${resource === "bonus_action" ? "бонусное действие" : "основное действие"})`;
  } else if (maneuver === "disengage_action" || maneuver === "disengage_bonus") {
    const bonusMovement = getBonusMovementOptions(entry);
    if (maneuver === "disengage_bonus" && !bonusMovement.disengage) return showToast("У существа нет особенности для Отхода бонусным действием");
    const resource = maneuver === "disengage_bonus" ? "bonus_action" : "action";
    const spent = spendMovementActionResource(turn, resource);
    if (!spent.ok) return showToast(spent.message);
    turn = spent.turn;
    flags.disengaged = true;
    title = "Отступление";
    description = `${entry.name || "Участник"}: отступление активно до конца хода (${resource === "bonus_action" ? "бонусное действие" : "основное действие"})`;
  } else if (maneuver === "stand_prone") {
    if (!rule.hasProne) return showToast("Участник не лежит");
    const standCost = Math.ceil(Math.max(rule.effectiveSpeed || rule.baseSpeed || safeNumber(entry.speed, 30), 0) / 2);
    if (standCost > rule.movementRemaining) return showToast(`Не хватает движения, чтобы встать: нужно ${standCost} фт.`);
    turn.movement_used = Math.max(0, safeNumber(turn.movement_used, 0) + standCost);
    turn.movement_remaining = Math.max(0, safeNumber(turn.movement_total, entry.speed) - turn.movement_used);
    removeCombatCondition(entry, "prone");
    title = "Встать";
    description = `${entry.name || "Участник"}: встал, потрачено ${standCost} фт. движения`;
  } else {
    return showToast("Неизвестный манёвр движения");
  }

  entry.turn_resources = turn;
  entry.turn_flags = flags;
  emitMasterEvent({ type: "combat", title, description, actor: entry.name || "Участник", combat_type: "move", scope: "public" });
  await persistMasterRoom();
  renderMasterRoom();
}

async function seedCombatScene(table) {
  if (!table) return;
  table.combat = normalizeCombat(table.combat, table);
  const scene = normalizeCombatScene(table.combat.scene, table);
  scene.map_name = displayText(scene.map_name || table.scene || table.title, "Сцена боя");
  scene.width = Math.max(60, safeNumber(scene.width, 120));
  scene.height = Math.max(40, safeNumber(scene.height, 80));
  scene.grid_enabled = true;
  scene.grid_size_ft = Math.max(1, safeNumber(scene.grid_size_ft, 5));
  table.combat.scene = scene;
  table.scene_state = scene;
  const placedEntries = [];
  table.combat.entries = safeArray(table.combat.entries).map((entry, index) => {
    const isEnemy = inferCombatEntityKind(entry) === "enemy";
    const desired = {
      ...normalizeCombatSceneToken(entry, index, entry.type),
      x: (isEnemy ? Math.round(scene.width * .68) : Math.round(scene.width * .24)) + ((index % 3) * scene.grid_size_ft),
      y: Math.round(scene.height * (isEnemy ? .35 : .65)) + (Math.floor(index / 3) * scene.grid_size_ft),
      z: 0,
    };
    const freePosition = findNearestFreeScenePosition(placedEntries, entry, desired, scene);
    entry.scene_state = { ...normalizeCombatSceneToken(entry, index, entry.type), ...freePosition };
    placedEntries.push(entry);
    return entry;
  });
  table.combat.active = true;
  emitMasterEvent({ type: "combat", title: "Сцена создана", description: `${scene.map_name}: ${scene.width}×${scene.height} фт., клетка ${scene.grid_size_ft} фт.`, combat_type: "scene" });
  await persistMasterRoom();
  renderMasterRoom();
}

function isMasterResolvedCombatAction(payload = {}) {
  const actionType = displayText(payload.action_type || payload.event_type, "").toLowerCase();
  return Boolean(
    safeArray(payload.attack_results).length
    || safeArray(payload.target_results).length
    || (payload.confirmed && payload.skip_roll && ["attack", "spell"].includes(actionType))
  );
}

function collectMasterResolvedActionResults(payload = {}) {
  const source = safeArray(payload.attack_results).length
    ? safeArray(payload.attack_results)
    : safeArray(payload.target_results).length
      ? safeArray(payload.target_results)
      : [payload];
  return source.map((item, index) => ({
    ...item,
    result_id: displayText(item?.result_id || item?.hit_id, `${displayText(payload.action_id, "action")}:${index}`),
    target_entry_id: item?.target_entry_id || payload.target_entry_id || "",
    target_name: item?.target_name || payload.target_name || "",
    damage: Math.max(0, safeNumber(item?.damage, index === 0 ? payload.damage : 0)),
    damage_type: displayText(item?.damage_type || payload.damage_type, ""),
    concentration_check: item?.concentration_check || (index === 0 ? payload.concentration_check : null),
  }));
}

function shouldApplyMasterResolvedDamage(result = {}, payload = {}) {
  if (!result.target_entry_id || safeNumber(result.damage, 0) <= 0) return false;
  const actionType = displayText(payload.action_type || payload.event_type, "").toLowerCase();
  if (["attack", "spell"].includes(actionType) && result.hit === false) return false;
  return true;
}

async function applyMasterResolvedActionMutations(table, payload = {}, current = {}) {
  if (!isMasterResolvedCombatAction(payload)) return { applied: false, hp_results: [], concentration_results: [] };
  const actionId = displayText(payload.action_id, makeId("action"));
  const results = collectMasterResolvedActionResults({ ...payload, action_id: actionId });
  const hpResults = [];
  const concentrationResults = [];
  const skippedIds = [];

  for (const result of results) {
    if (shouldApplyMasterResolvedDamage(result, payload)) {
      const hpResult = await patchCombatHp(
        table,
        result.target_entry_id,
        -Math.abs(safeNumber(result.damage, 0)),
        "damage",
        {
          damageType: result.damage_type,
          skipConfirm: true,
          dedupe: false,
          deferPersist: true,
          suppressRender: true,
          actionId,
          resultId: result.result_id,
          sourceName: current.name || payload.actor_name || "",
          source: result.attack_name || payload.spell_name || payload.attack_name || "combat",
        },
      );
      hpResults.push(hpResult);
      if (hpResult?.requires_turn_advance && hpResult.entry_id) skippedIds.push(hpResult.entry_id);
    }

    if (result.concentration_check) {
      const concentrationResult = await handleMasterConcentrationCheck(table, {
        entryId: result.target_entry_id,
        ...result.concentration_check,
        source: result.attack_name || payload.spell_name || "damage",
        damage: result.damage,
        action_id: actionId,
        result_id: result.result_id,
        dedupe: false,
        deferPersist: true,
        suppressRender: true,
      });
      concentrationResults.push(concentrationResult);
    }
  }

  if (skippedIds.length) {
    await advanceTurn(table, {
      skippedIds: Array.from(new Set(skippedIds)),
      deferPersist: true,
      suppressRender: true,
    });
  }

  return { applied: true, action_id: actionId, hp_results: hpResults, concentration_results: concentrationResults };
}

function appendMasterRejectedCombatAction(table, payload = {}, current = {}, reason = "Действие отклонено") {
  const createdAt = new Date().toISOString();
  const actionId = displayText(payload.action_id, makeId("action"));
  const logEntry = {
    id: makeId("log"),
    action_id: actionId,
    event_type: displayText(payload.event_type || payload.action_type, "spell"),
    entry_id: current.entry_id || payload.entry_id || "",
    target_entry_id: payload.target_entry_id || "",
    actor_name: payload.actor_name || current.name || "Участник",
    target_name: payload.target_name || "",
    reason,
    summary: reason,
    scope: payload.scope || "public",
    turn_resource: "none",
    round: Math.max(1, safeNumber(table?.combat?.round, 1)),
    outcome: "отменено",
    spell_id: displayText(payload.spell_id, ""),
    spell_name: displayText(payload.spell_name, ""),
    spell_level: Math.max(0, safeNumber(payload.spell_cast_level ?? payload.spell_level, 0)),
    created_at: createdAt,
  };
  table.combat.log = [logEntry, ...safeArray(table.combat.log)].slice(0, 120);
  emitMasterEvent({
    type: logEntry.event_type === "spell" ? "spell" : "roll",
    title: "Действие отклонено",
    description: reason,
    actor: logEntry.actor_name,
    entry_id: logEntry.entry_id,
    target_entry_id: logEntry.target_entry_id,
    round: logEntry.round,
    combat_type: logEntry.event_type,
    outcome: "отменено",
    scope: payload.scope || "public",
  });
  return logEntry;
}

async function addCombatRoll(table, payload = {}) {
  if (!payload?.skip_confirm && !payload?.confirmed) {
    const eventTypeForConfirm = displayText(payload.event_type || payload.type, "roll").toLowerCase();
    const hasImmediateHpPatch = ["damage", "heal"].includes(eventTypeForConfirm) && safeNumber(payload.damage, 0) > 0;
    if (!hasImmediateHpPatch && !confirmMasterAction(combatPayloadConfirmText(table, payload))) return;
  }

  table.combat = normalizeCombat(table.combat, table);
  const actionId = displayText(payload.action_id, makeId("action"));
  payload = { ...payload, action_id: actionId };
  const rawEventType = displayText(payload.event_type || payload.type, "roll");
  const current = table.combat.entries.find((entry) => String(entry.entry_id) === String(payload.entry_id || payload.actor_entry_id || "")) || table.combat.entries[table.combat.turn_index] || {};
  const target = table.combat.entries.find((entry) => String(entry.entry_id) === String(payload.target_entry_id || "")) || table.combat.entries.find((entry) => entry.entry_id !== current.entry_id) || {};
  const isSpell = displayText(payload.action_type || payload.event_type, "").toLowerCase() === "spell" || Boolean(payload.spell_name || payload.spell_id);

  const isTransactionalAction = isSpell || isMasterResolvedCombatAction(payload);
  // Подтверждённые атака и заклинание подтверждают ресурс хода в одной очереди с HP,
  // ячейкой, эффектами и журналом. Частично применённое действие не допускается.
  if (isTransactionalAction) {
    const resource = displayText(payload.turn_resource, "none");
    const amount = resource === "movement" ? Math.max(0, safeNumber(payload.movement_cost, 0)) : 1;
    const availability = getMasterTurnResourceAvailability(current, resource, amount);
    if (!availability.ok) {
      const reason = `${current.name || "Участник"}: ${getMasterTurnResourceLabel(resource)} уже недоступно — действие не применено.`;
      appendMasterRejectedCombatAction(table, payload, current, reason);
      showToast(reason);
      await persistMasterRoom();
      renderMasterRoom();
      return { ok: false, reason: "resource_unavailable" };
    }
  }

  // Сначала только проверяем все стоимости. До подтверждения всех трёх слоёв
  // (ход, выбранный пул ячеек, классовый ресурс) состояние боя не меняется.
  const spellPlan = prepareMasterSpellRuntimeState(table, payload, current, target);
  if (spellPlan.is_spell && !spellPlan.ok) {
    const poolLabel = displayText(spellPlan.slot?.pool_label, "Ячейки заклинаний");
    const reason = `${current.name || "Участник"}: нет доступной ячейки ${spellPlan.cast_level} круга в пуле «${poolLabel}» — заклинание не применено.`;
    appendMasterRejectedCombatAction(table, payload, current, reason);
    showToast(reason);
    await persistMasterRoom();
    renderMasterRoom();
    return { ok: false, reason: spellPlan.reason || "spell_slot_unavailable" };
  }

  const classResourcePlan = inspectMasterClassResourceCost(current, payload);
  if (!classResourcePlan.ok) {
    const reason = classResourcePlan.reason === "class_resource_not_found"
      ? `${current.name || "Участник"}: ресурс «${classResourcePlan.label || "Классовый ресурс"}» не найден — действие не применено.`
      : `${current.name || "Участник"}: недостаточно ресурса «${classResourcePlan.label || "Классовый ресурс"}» (${classResourcePlan.remaining}/${classResourcePlan.total}, требуется ${classResourcePlan.cost}) — действие не применено.`;
    appendMasterRejectedCombatAction(table, payload, current, reason);
    showToast(reason);
    await persistMasterRoom();
    renderMasterRoom();
    return { ok: false, reason: classResourcePlan.reason || "class_resource_unavailable" };
  }

  const costSnapshot = createMasterCombatCostSnapshot(current);
  if (isTransactionalAction && payload.turn_resource && payload.turn_resource !== "none") {
    const spendResult = await spendCombatTurnResource(table, {
      entryId: current.entry_id,
      resource: payload.turn_resource,
      actionType: displayText(payload.action_type || payload.event_type, "combat"),
      amount: payload.turn_resource === "movement" ? Math.max(0, safeNumber(payload.movement_cost, 0)) : 1,
    }, { deferPersist: true, suppressRender: true, skipNormalize: true });
    if (!spendResult.ok) {
      restoreMasterCombatCostSnapshot(current, costSnapshot);
      const reason = `${current.name || "Участник"}: ${spendResult.message || "ресурс хода недоступен"} — действие не применено.`;
      appendMasterRejectedCombatAction(table, payload, current, reason);
      showToast(reason);
      await persistMasterRoom();
      renderMasterRoom();
      return { ok: false, reason: spendResult.reason || "resource_unavailable" };
    }
  }

  const classResourceRuntime = spendMasterClassResourceCost(current, payload);
  if (!classResourceRuntime.ok) {
    restoreMasterCombatCostSnapshot(current, costSnapshot);
    const reason = `${current.name || "Участник"}: ресурс «${classResourceRuntime.label || "Классовый ресурс"}» изменился до подтверждения — действие отменено без списаний.`;
    appendMasterRejectedCombatAction(table, payload, current, reason);
    showToast(reason);
    await persistMasterRoom();
    renderMasterRoom();
    return { ok: false, reason: classResourceRuntime.reason || "class_resource_commit_failed" };
  }

  const spellRuntime = commitMasterSpellRuntimeState(table, payload, current, spellPlan);
  if (spellRuntime.is_spell && !spellRuntime.ok) {
    restoreMasterCombatCostSnapshot(current, costSnapshot);
    const poolLabel = displayText(spellRuntime.slot?.pool_label, "Ячейки заклинаний");
    const reason = `${current.name || "Участник"}: пул «${poolLabel}» изменился до подтверждения — действие отменено без списаний.`;
    appendMasterRejectedCombatAction(table, payload, current, reason);
    showToast(reason);
    await persistMasterRoom();
    renderMasterRoom();
    return { ok: false, reason: spellRuntime.reason || "spell_slot_commit_failed" };
  }

  const mutationResult = await applyMasterResolvedActionMutations(table, payload, current);
  const journalEventType = spellRuntime.is_spell
    ? "spell"
    : payload.action_type === "attack"
      ? "attack"
      : rawEventType;
  const resolvedPayload = rawEventType === "note" || payload.skip_roll || payload.attack_total !== undefined || payload.outcome;
  const result = resolvedPayload
    ? {
        dice: displayText(payload.dice, ""),
        rolls: safeArray(payload.attack_roll?.rolls || payload.rolls),
        modifier: safeNumber(payload.modifier ?? payload.attack_bonus, 0),
        total: payload.attack_total ?? payload.roll_total ?? null,
      }
    : parseDice(payload.dice || "d20");
  const createdAt = new Date().toISOString();
  const summary = resolvedPayload
    ? displayText(payload.summary || payload.description || payload.reason, journalEventType === "spell" ? "Заклинание" : "Событие боя")
    : `${result.rolls.join(" + ")}${result.modifier ? ` ${result.modifier > 0 ? "+" : "-"} ${Math.abs(result.modifier)}` : ""} = ${result.total}`;
  const lastRoll = {
    ...result,
    action_id: actionId,
    actor_name: payload.actor_name || current.name || "Участник",
    target_name: payload.target_name || target.name || "",
    reason: payload.reason || (journalEventType === "spell" ? payload.spell_name || "Заклинание" : rawEventType === "note" ? "Заметка боя" : "Бросок"),
    event_type: journalEventType,
    created_at: createdAt,
  };
  table.combat.last_roll = lastRoll;

  const slotText = spellRuntime.is_spell && spellRuntime.slot?.ok && spellRuntime.slot?.level > 0 && spellRuntime.slot.tracked
    ? ` • ${displayText(spellRuntime.slot.pool_label, "Ячейки заклинаний")}: ${spellRuntime.slot.level} круг ${spellRuntime.slot.remaining}/${spellRuntime.slot.total}`
    : spellRuntime.is_spell && spellRuntime.slot?.ok && spellRuntime.slot?.untracked
      ? ` • ячейки ${spellRuntime.slot.level} круга не отслеживаются`
      : "";
  const concentrationText = spellRuntime.concentration ? " • концентрация" : "";
  const classResourceText = classResourceRuntime?.tracked && classResourceRuntime?.cost > 0
    ? ` • ${classResourceRuntime.label}: ${classResourceRuntime.remaining}/${classResourceRuntime.total}`
    : classResourceRuntime?.untracked && classResourceRuntime?.cost > 0
      ? ` • ${classResourceRuntime.label}: расход подтверждён GM, числовой пул не отслеживается`
      : "";
  const castLevel = Math.max(0, safeNumber(spellRuntime.cast_level ?? payload.spell_cast_level ?? payload.spell_level, 0));
  const baseLevel = Math.max(0, safeNumber(spellRuntime.base_level ?? payload.spell_level, 0));
  const effectIds = safeArray(spellRuntime.effects).map((effect) => effect?.id).filter(Boolean);

  table.combat.log = [{
    id: makeId("log"),
    action_id: actionId,
    event_type: lastRoll.event_type,
    entry_id: current.entry_id || payload.entry_id || "",
    target_entry_id: target.entry_id || payload.target_entry_id || "",
    actor_name: lastRoll.actor_name,
    target_name: lastRoll.target_name,
    reason: `${lastRoll.reason}${slotText}${classResourceText}${concentrationText}`,
    dice: result.dice,
    total: result.total,
    summary,
    scope: payload.scope || "public",
    turn_resource: payload.turn_resource || "none",
    round: Math.max(1, safeNumber(table.combat.round, 1)),
    modifier: safeNumber(payload.modifier, result.modifier || 0),
    roll_total: payload.roll_total ?? result.total,
    damage: safeNumber(payload.damage, 0),
    damage_type: displayText(payload.damage_type, ""),
    outcome: displayText(payload.outcome, ""),
    spell_id: displayText(payload.spell_id, ""),
    spell_name: displayText(payload.spell_name, ""),
    spell_base_level: baseLevel,
    spell_level: castLevel,
    spell_cast_level: castLevel,
    spell_slot_pool_id: displayText(spellRuntime.slot?.pool_id || payload.spell_slot_pool_id, ""),
    spell_slot_pool_type: displayText(spellRuntime.slot?.pool_type || payload.spell_slot_pool_type, ""),
    spell_slot_pool_label: displayText(spellRuntime.slot?.pool_label || payload.spell_slot_pool_label, ""),
    spell_slot_remaining: spellRuntime.slot?.remaining ?? null,
    class_resource_id: displayText(classResourceRuntime?.resource_id || payload.class_resource_id, ""),
    class_resource_key: displayText(classResourceRuntime?.resource_key || payload.class_resource_key, ""),
    class_resource_label: displayText(classResourceRuntime?.label || payload.class_resource_label, ""),
    class_resource_cost: Math.max(0, safeNumber(classResourceRuntime?.cost ?? payload.class_resource_cost, 0)),
    class_resource_remaining: classResourceRuntime?.remaining ?? null,
    concentration: Boolean(spellRuntime.concentration),
    effect_id: effectIds[0] || null,
    effect_ids: effectIds,
    hp_mutations: safeArray(mutationResult.hp_results).filter((item) => item?.ok).length,
    created_at: lastRoll.created_at,
  }, ...safeArray(table.combat.log)].slice(0, 120);

  emitMasterEvent({
    type: rawEventType === "note" && !spellRuntime.is_spell ? "note" : journalEventType === "spell" ? "spell" : "roll",
    title: lastRoll.reason,
    description: `${lastRoll.actor_name}${result.total === null ? "" : `: ${result.total}`}${slotText}${classResourceText}${concentrationText}`,
    actor: lastRoll.actor_name,
    target_name: lastRoll.target_name,
    entry_id: current.entry_id || payload.entry_id || "",
    target_entry_id: target.entry_id || payload.target_entry_id || "",
    round: Math.max(1, safeNumber(table.combat.round, 1)),
    dice: result.dice,
    total: result.total,
    combat_type: lastRoll.event_type,
    turn_resource: payload.turn_resource || "none",
    damage: safeNumber(payload.damage, 0),
    damage_type: displayText(payload.damage_type, ""),
    outcome: displayText(payload.outcome, ""),
    spell_base_level: baseLevel,
    spell_level: castLevel,
    spell_cast_level: castLevel,
    spell_slot_pool_id: displayText(spellRuntime.slot?.pool_id || payload.spell_slot_pool_id, ""),
    spell_slot_pool_type: displayText(spellRuntime.slot?.pool_type || payload.spell_slot_pool_type, ""),
    spell_slot_pool_label: displayText(spellRuntime.slot?.pool_label || payload.spell_slot_pool_label, ""),
    spell_slot_remaining: spellRuntime.slot?.remaining ?? null,
    class_resource_id: displayText(classResourceRuntime?.resource_id || payload.class_resource_id, ""),
    class_resource_key: displayText(classResourceRuntime?.resource_key || payload.class_resource_key, ""),
    class_resource_label: displayText(classResourceRuntime?.label || payload.class_resource_label, ""),
    class_resource_cost: Math.max(0, safeNumber(classResourceRuntime?.cost ?? payload.class_resource_cost, 0)),
    class_resource_remaining: classResourceRuntime?.remaining ?? null,
    concentration: Boolean(spellRuntime.concentration),
    effect_ids: effectIds,
    action_id: actionId,
    scope: payload.scope || "public",
  });

  await persistMasterRoom();
  renderMasterRoom();
  return { ok: true, action_id: actionId, mutation_result: mutationResult, spell_runtime: spellRuntime, class_resource_runtime: classResourceRuntime };
}


const MASTER_COMBAT_HP_DEDUPE_WINDOW_MS = 650;
const MASTER_COMBAT_HP_RECENT = new Map();
const MASTER_COMBAT_CONCENTRATION_RECENT = new Map();
let MASTER_COMBAT_MUTATION_QUEUE = Promise.resolve();

function enqueueMasterCombatMutation(task) {
  const run = () => Promise.resolve().then(task);
  MASTER_COMBAT_MUTATION_QUEUE = MASTER_COMBAT_MUTATION_QUEUE.then(run, run);
  return MASTER_COMBAT_MUTATION_QUEUE;
}

function isRecentMasterCombatMutation(store, key, windowMs = MASTER_COMBAT_HP_DEDUPE_WINDOW_MS) {
  const now = Date.now();
  const previous = safeNumber(store.get(key), 0);
  store.set(key, now);
  if (store.size > 160) {
    Array.from(store.entries()).forEach(([storedKey, timestamp]) => {
      if (now - safeNumber(timestamp, 0) > windowMs * 4) store.delete(storedKey);
    });
  }
  return previous > 0 && now - previous < windowMs;
}

function masterCombatConditionName(value) {
  return normalizeCombatConditionKey(value?.name || value?.title || value?.key || value);
}

function setMasterCombatTerminalConditions(entry = {}) {
  const terminal = new Set(["dead", "killed", "defeated", "down", "unconscious", "dying"]);
  const retained = safeArray(entry.conditions).filter((condition) => !terminal.has(masterCombatConditionName(condition)));
  const status = deriveMasterCombatStatus(entry);
  if (status === "dead") retained.push("dead");
  if (status === "down") retained.push("down");
  entry.conditions = Array.from(new Set(retained.map((item) => typeof item === "string" ? item : item)));
  entry.status = status;
  return entry;
}

function syncMasterCombatHpMirrors(table, entry = {}) {
  const hpCurrent = Math.max(0, safeNumber(entry.hp_current, 0));
  const hpMax = Math.max(1, safeNumber(entry.hp_max, 1));
  const tempHp = Math.max(0, safeNumber(entry.temp_hp, 0));

  if (entry.combat_profile && typeof entry.combat_profile === "object") {
    entry.combat_profile.hp_current = hpCurrent;
    entry.combat_profile.hp_max = hpMax;
    entry.combat_profile.temp_hp = tempHp;
    entry.combat_profile.status = entry.status;
  }

  if (entry.sheet && typeof entry.sheet === "object") {
    if (!entry.sheet.vitality || typeof entry.sheet.vitality !== "object") entry.sheet.vitality = {};
    const vitality = entry.sheet.vitality;
    const writeValue = (key, value) => {
      const old = vitality[key] && typeof vitality[key] === "object" ? vitality[key] : {};
      vitality[key] = { ...old, value };
    };
    writeValue("hp-current", hpCurrent);
    writeValue("hp-max", hpMax);
    writeValue("hp-temp", tempHp);
    vitality.isDying = entry.status === "down";
  }

  if (entry.membership_id) {
    const member = safeArray(table?.members).find((item) => String(item.id || "") === String(entry.membership_id || ""));
    if (member) {
      member.hp_current = hpCurrent;
      member.hp_max = hpMax;
      member.temp_hp = tempHp;
      member.status = entry.status;
      member.conditions = cloneCombatProfileValue(entry.conditions, []);
    }
  }
}

function appendMasterCombatHpLog(table, payload = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const createdAt = new Date().toISOString();
  const type = payload.type === "heal" ? "heal" : "damage";
  const title = type === "heal" ? "Лечение" : "Урон";
  const parts = [];
  if (type === "damage") {
    parts.push(`заявлено ${Math.max(0, safeNumber(payload.requested, 0))}`);
    if (safeNumber(payload.temp_absorbed, 0) > 0) parts.push(`временные HP −${payload.temp_absorbed}`);
    parts.push(`обычные HP −${Math.max(0, safeNumber(payload.hp_applied, 0))}`);
  } else {
    parts.push(`восстановлено ${Math.max(0, safeNumber(payload.hp_applied, 0))}`);
    if (safeNumber(payload.requested, 0) > safeNumber(payload.hp_applied, 0)) parts.push("лишнее лечение отсечено максимумом HP");
  }
  const statusMark = payload.status === "dead" ? " ✕" : payload.status === "down" ? " ↓" : "";
  const summary = `${payload.name || "Цель"}${statusMark}: ${parts.join(" • ")} • HP ${payload.hp_current}/${payload.hp_max}${payload.temp_hp > 0 ? ` • временные ${payload.temp_hp}` : ""}${payload.damage_type ? ` • ${payload.damage_type}` : ""}`;
  const logEntry = {
    id: makeId("log"),
    action_id: payload.action_id || "",
    result_id: payload.result_id || "",
    event_type: type,
    entry_id: payload.entry_id || "",
    target_entry_id: payload.entry_id || "",
    actor_name: payload.source_name || "",
    target_name: payload.name || "",
    reason: title,
    summary,
    scope: payload.scope || "public",
    turn_resource: "none",
    round: Math.max(1, safeNumber(table.combat.round, 1)),
    damage: type === "damage" ? Math.max(0, safeNumber(payload.hp_applied, 0) + safeNumber(payload.temp_absorbed, 0)) : 0,
    healing: type === "heal" ? Math.max(0, safeNumber(payload.hp_applied, 0)) : 0,
    damage_type: payload.damage_type || "",
    hp_before: payload.hp_before,
    hp_after: payload.hp_current,
    temp_hp_before: payload.temp_hp_before,
    temp_hp_after: payload.temp_hp,
    status: payload.status || "",
    created_at: createdAt,
  };
  table.combat.log = [logEntry, ...safeArray(table.combat.log)].slice(0, 160);
  table.combat.last_hp_change = cloneCombatProfileValue(logEntry, {});
  emitMasterEvent({
    type,
    title,
    description: summary,
    actor: payload.source_name || "",
    target_name: payload.name || "",
    target_entry_id: payload.entry_id || "",
    round: logEntry.round,
    combat_type: type,
    damage: logEntry.damage,
    healing: logEntry.healing,
    damage_type: payload.damage_type || "",
    action_id: payload.action_id || "",
    result_id: payload.result_id || "",
    scope: payload.scope || "public",
  });
  return logEntry;
}

// Изменение ОЗ в локальном контуре с дедупликацией ручных GM-действий. Общий бой использует серверный путь.
async function patchCombatHp(table, entryId, delta, type = "damage", options = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const entry = table.combat.entries.find((item) => String(item.entry_id || "") === String(entryId || ""));
  if (!entry) return { ok: false, reason: "entry_not_found" };

  const mode = type === "heal" || safeNumber(delta, 0) > 0 ? "heal" : "damage";
  const requested = Math.max(0, Math.abs(safeNumber(delta, 0)));
  if (requested <= 0) return { ok: false, reason: "zero" };

  // Временная дедупликация нужна только ручным кнопкам GM. Результаты серии
  // атак имеют разные result_id и должны применяться даже при одинаковом уроне.
  if (options.dedupe !== false) {
    const dedupeKey = displayText(options.dedupeKey || options.mutationId, "") || [
      mode,
      entry.entry_id,
      requested,
      displayText(options.damageType, "").toLowerCase(),
      displayText(options.source, "").toLowerCase(),
    ].join("|");
    if (isRecentMasterCombatMutation(MASTER_COMBAT_HP_RECENT, dedupeKey)) {
      console.warn("Master Room: duplicate HP mutation ignored", dedupeKey);
      return { ok: false, reason: "duplicate" };
    }
  }

  const signedDelta = mode === "heal" ? requested : -requested;
  if (!options.skipConfirm && !confirmMasterAction(hpPatchConfirmText(table, entryId, signedDelta, mode))) {
    return { ok: false, reason: "cancelled" };
  }

  const hpMax = Math.max(1, safeNumber(entry.hp_max, 1));
  const hpBefore = Math.max(0, Math.min(hpMax, safeNumber(entry.hp_current, 0)));
  const tempBefore = Math.max(0, safeNumber(entry.temp_hp, 0));
  const wasEligible = isEligibleCombatTurn(entry);
  let hpApplied = 0;
  let tempAbsorbed = 0;

  if (mode === "damage") {
    tempAbsorbed = Math.min(tempBefore, requested);
    const remainingDamage = Math.max(0, requested - tempAbsorbed);
    entry.temp_hp = Math.max(0, tempBefore - tempAbsorbed);
    const hpAfter = Math.max(0, hpBefore - remainingDamage);
    hpApplied = hpBefore - hpAfter;
    entry.hp_current = hpAfter;
  } else {
    const hpAfter = Math.min(hpMax, hpBefore + requested);
    hpApplied = hpAfter - hpBefore;
    entry.hp_current = hpAfter;
    entry.temp_hp = tempBefore;
  }

  entry.hp_max = hpMax;
  setMasterCombatTerminalConditions(entry);
  if (["down", "dead"].includes(entry.status) && entry.concentration) {
    // Недееспособное существо сразу теряет концентрацию; отдельный спасбросок
    // уже не нужен, даже если combat.js успел подготовить его до применения HP.
    removeMasterConcentration(table, entry.entry_id, `${entry.name || "Участник"} потерял концентрацию из-за недееспособности.`);
  }
  if (entry.status === "down") resetCombatEntryTurnResources(entry);
  syncMasterCombatHpMirrors(table, entry);
  const result = {
    ok: true,
    action_id: displayText(options.actionId, ""),
    result_id: displayText(options.resultId, ""),
    type: mode,
    entry_id: entry.entry_id,
    name: entry.name || "Цель",
    requested,
    hp_before: hpBefore,
    hp_current: entry.hp_current,
    hp_max: hpMax,
    hp_applied: hpApplied,
    temp_hp_before: tempBefore,
    temp_hp: entry.temp_hp,
    temp_absorbed: tempAbsorbed,
    damage_type: displayText(options.damageType, ""),
    status: entry.status,
    scope: options.scope || "public",
    source_name: options.sourceName || "",
  };
  entry.last_hp_change = cloneCombatProfileValue(result, {});
  appendMasterCombatHpLog(table, result);

  const current = table.combat.entries[table.combat.turn_index];
  const becameDeadCurrentEnemy = wasEligible
    && isDeadEnemyCombatEntry(entry)
    && String(current?.entry_id || "") === String(entry.entry_id || "");
  if (becameDeadCurrentEnemy) {
    if (options.deferPersist) {
      result.requires_turn_advance = true;
      return result;
    }
    await advanceTurn(table, { skippedIds: [entry.entry_id] });
    return result;
  }

  if (!options.deferPersist) await persistMasterRoom();
  if (!options.suppressRender) renderMasterRoom();
  return result;
}

function appendMasterConcentrationLog(table, entry = {}, payload = {}, broken = false, spellName = "") {
  table.combat = normalizeCombat(table.combat, table);
  const createdAt = new Date().toISOString();
  const dc = Math.max(10, safeNumber(payload.dc, 10));
  const total = safeNumber(payload.total, 0);
  const summary = `${entry.name || "Участник"}: ${total} против Сл ${dc} — ${broken ? "концентрация сорвана" : "концентрация сохранена"}${spellName ? ` (${spellName})` : ""}`;
  const logEntry = {
    id: makeId("log"),
    action_id: payload.action_id || "",
    result_id: payload.result_id || "",
    event_type: "check",
    combat_type: "concentration",
    entry_id: entry.entry_id || "",
    target_entry_id: entry.entry_id || "",
    actor_name: entry.name || "",
    target_name: entry.name || "",
    reason: "Проверка концентрации",
    summary,
    dice: payload.dice || "d20",
    total,
    dc,
    outcome: broken ? "провал" : "успех",
    damage: Math.max(0, safeNumber(payload.damage, 0)),
    scope: "public",
    // Проверка концентрации прерывает действие, но не тратит ресурс реакции.
    turn_resource: "none",
    round: Math.max(1, safeNumber(table.combat.round, 1)),
    created_at: createdAt,
  };
  table.combat.log = [logEntry, ...safeArray(table.combat.log)].slice(0, 160);
  emitMasterEvent({
    type: "roll",
    title: "Проверка концентрации",
    description: summary,
    actor: entry.name || "",
    entry_id: entry.entry_id || "",
    round: logEntry.round,
    dice: logEntry.dice,
    total,
    combat_type: "check",
    outcome: logEntry.outcome,
    action_id: payload.action_id || "",
    result_id: payload.result_id || "",
    scope: "public",
  });
  return logEntry;
}

async function handleMasterConcentrationCheck(table, payload = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const entryId = payload.entryId || payload.entry_id;
  const entry = table.combat.entries.find((item) => String(item.entry_id || "") === String(entryId || ""));
  if (!entry) return { ok: false, reason: "entry_not_found" };

  if (payload.dedupe !== false) {
    const dedupeKey = displayText(payload.dedupeKey || payload.result_id, "") || [
      entry.entry_id,
      safeNumber(payload.dc, 10),
      safeNumber(payload.total, 0),
      Boolean(payload.success),
      safeNumber(payload.damage, 0),
      displayText(payload.source, ""),
    ].join("|");
    if (isRecentMasterCombatMutation(MASTER_COMBAT_CONCENTRATION_RECENT, dedupeKey)) {
      return { ok: false, reason: "duplicate" };
    }
  }

  const active = entry.concentration && typeof entry.concentration === "object" ? entry.concentration : null;
  if (!active) return { ok: false, reason: "not_concentrating" };
  const success = payload.success !== undefined
    ? Boolean(payload.success)
    : safeNumber(payload.total, 0) >= Math.max(10, safeNumber(payload.dc, 10));
  const spellName = displayText(active.spell_name || active.name, "Заклинание");
  entry.last_concentration_check = {
    action_id: payload.action_id || "",
    result_id: payload.result_id || "",
    dc: Math.max(10, safeNumber(payload.dc, 10)),
    total: safeNumber(payload.total, 0),
    success,
    damage: Math.max(0, safeNumber(payload.damage, 0)),
    created_at: new Date().toISOString(),
  };

  if (!success) {
    removeMasterConcentration(table, entry.entry_id, `${entry.name || "Участник"} не удержал ${spellName}.`);
  }
  appendMasterConcentrationLog(table, entry, payload, !success, spellName);
  if (!payload.deferPersist) await persistMasterRoom();
  if (!payload.suppressRender) renderMasterRoom();
  return { ok: true, success, broken: !success, spell_name: spellName };
}

async function patchCombatEntry(table, entryId, patch = {}) {
  table.combat = normalizeCombat(table.combat, table);
  const entry = table.combat.entries.find((item) => String(item.entry_id) === String(entryId));
  if (!entry) return;

  const scalarText = ["name", "status", "class_name", "race"];
  scalarText.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(patch, field)) entry[field] = safeText(patch[field], entry[field]);
  });
  const scalarNumber = ["hp_current", "hp_max", "temp_hp", "ac", "initiative", "speed", "proficiency_bonus"];
  scalarNumber.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(patch, field)) entry[field] = safeNumber(patch[field], entry[field]);
  });
  const arrayFields = [
    "spell_slots", "spells", "attacks", "features", "buffs", "debuffs", "conditions",
    "resistances", "vulnerabilities", "immunities", "inventory", "items", "equipped_items",
    "spell_slot_pools", "spellcasting_profiles", "class_progression", "hit_dice", "class_resources",
    // Round 55: combat.js v21 сохраняет расход recharge/зарядов/легендарных
    // очков через onSaveCombatant. Без этих полей патч раньше молча отбрасывался.
    "monster_resources", "actions", "bonus_actions", "reactions", "legendary_actions",
    "mythic_actions", "lair_actions", "multiattacks",
  ];
  arrayFields.forEach((field) => {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) return;
    entry[field] = field === "spell_slots"
      ? normalizeMasterRuntimeSpellSlots(patch[field])
      : field === "spells"
        ? sanitizeMasterCombatSpellCollection(patch[field])
        : safeArray(cloneCombatProfileValue(patch[field], []));
  });
  const objectFields = ["spellcasting", "combat_profile", "turn_resources", "turn_flags", "scene_state", "sheet", "concentration", "pact_magic", "class_resources_by_class", "monster_resources_by_id", "legendary_action_points", "bestiary_compiled", "bestiary_summary"];
  objectFields.forEach((field) => {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) return;
    entry[field] = patch[field] === null ? null : cloneCombatProfileValue(patch[field], entry[field] || {});
  });
  entry.hp_max = Math.max(1, safeNumber(entry.hp_max, 1));
  entry.hp_current = Math.max(0, Math.min(entry.hp_max, safeNumber(entry.hp_current, 0)));
  entry.temp_hp = Math.max(0, safeNumber(entry.temp_hp, 0));
  entry.speed = Math.max(0, safeNumber(entry.speed, 0));
  entry.status = deriveMasterCombatStatus(entry);
  if (Object.prototype.hasOwnProperty.call(patch, "monster_resources")) {
    setMasterMonsterResources(entry, entry.monster_resources);
  }
  syncMasterSpellSlotsIntoSheet(entry);
  await persistMasterRoom();
  renderMasterRoom();
}

async function removeCombatEntry(table, entryId) {
  table.combat = normalizeCombat(table.combat, table);
  table.combat.entries = table.combat.entries.filter((entry) => String(entry.entry_id) !== String(entryId));
  await persistMasterRoom();
  renderMasterRoom();
}

async function addEnemy(table) {
  table.combat = normalizeCombat(table.combat, table);
  const name = prompt("Имя врага", "Гоблин-разведчик");
  if (!name) return;
  if (!confirmMasterAction(`Добавить ручного врага?\n\n${trimText(name)}\nКД 14 • HP 18 • скорость 30 фт.`)) return;
  table.combat.entries.push({
    entry_id: makeId("enemy"),
    type: "enemy",
    entity_kind: "enemy",
    disposition: "hostile",
    name: trimText(name),
    initiative: rollDie(20),
    hp_current: 18,
    hp_max: 18,
    ac: 14,
    speed: 30,
    status: "",
    conditions: [],
    source_kind: "manual",
    items: [],
    buffs: [],
    scene_state: normalizeCombatSceneToken({ type: "enemy" }, safeArray(table.combat.entries).length, "enemy"),
    turn_resources: makeDefaultTurnResources(30),
  });
  table.combat.active = true;
  emitMasterEvent({ type: "combat", title: "Добавлен враг", description: name, combat_type: "spawn" });
  await persistMasterRoom();
  renderMasterRoom();
}

async function startCombat(table) {
  const currentMember = getCurrentMember(table);
  const localSnapshot = currentMember ? getLssSnapshot() : null;
  if (currentMember && localSnapshot && canAutoSyncMasterLssMember(currentMember, localSnapshot)) {
    applyLssSnapshotToMember(currentMember, localSnapshot);
  }
  const profileAudit = getMasterPartyProfileDiagnostics(table);
  if (profileAudit.duplicate_groups.length) {
    const duplicates = profileAudit.duplicate_groups.map((group) => group.names.join(" = ")).join("\n");
    if (!confirmMasterAction(`В партии найдены одинаковые снимки LSS:

${duplicates}

Продолжить тест? Ресурсы всё равно будут изолированы по участникам, но это может быть ошибкой привязки.`)) return;
  }
  if (profileAudit.unbound.length) {
    const names = profileAudit.unbound.map((member) => displayText(member.selected_character_name || member.nickname, "Персонаж")).join(", ");
    if (!confirmMasterAction(`У участников нет закреплённого compiled-снимка: ${names}.

Начать бой с legacy/raw профилями?`)) return;
  }
  const blockedMembers = safeArray(table?.members).filter((member) => member?.lss_readiness?.status === "blocked");
  if (blockedMembers.length) {
    const summary = blockedMembers.map((member) => {
      const keys = safeArray(member.lss_readiness?.blocking_keys).slice(0, 5).join(", ");
      return `${displayText(member.selected_character_name || member.nickname, "Персонаж")}${keys ? `: ${keys}` : ""}`;
    }).join("\n");
    if (!confirmMasterAction(`В партии есть заблокированные профили LSS:\n\n${summary}\n\nНачать бой всё равно? Формулы будут переданы из compiled-профиля, но спорные источники останутся помечены для GM.`)) return;
  }
  table.combat = normalizeCombat({}, table);
  table.combat.active = true;
  table.combat.entries = safeArray(table.members).map((member, index) => ({
    entry_id: `member:${member.id}`,
    membership_id: member.id,
    profile_binding_id: displayText(member.profile_binding_id, ""),
    profile_character_id: displayText(member.profile_character_id, ""),
    profile_fingerprint: displayText(member.profile_fingerprint, ""),
    profile_revision: displayText(member.profile_revision, ""),
    profile_owner_user_id: displayText(member.profile_owner_user_id, ""),
    type: "member",
    name: member.selected_character_name || member.nickname,
    player_name: member.nickname,
    portrait_url: member.portrait_url,
    initiative: rollDie(20) + safeNumber(member.initiative, 0),
    hp_current: member.hp_current,
    hp_max: member.hp_max,
    ac: member.ac,
    speed: safeNumber(member.speed, 30),
    temp_hp: safeNumber(member.temp_hp, 0),
    status: "",
    conditions: safeArray(cloneCombatProfileValue(member.conditions, [])),
    source_kind: "lss",
    entity_kind: "character",
    level: safeNumber(member.level, 1),
    class_name: displayText(member.class_name, ""),
    subclass: displayText(member.subclass, ""),
    race: displayText(member.race, ""),
    subrace: displayText(member.subrace, ""),
    background: displayText(member.background, ""),
    proficiency_bonus: safeNumber(member.proficiency_bonus, 2),
    abilities: cloneCombatProfileValue(member.abilities, {}),
    saves: cloneCombatProfileValue(member.saves, {}),
    skills: cloneCombatProfileValue(member.skills, {}),
    attacks: safeArray(cloneCombatProfileValue(member.attacks, [])),
    spells: sanitizeMasterCombatSpellCollection(cloneCombatProfileValue(member.spells, [])),
    spell_slots: normalizeMasterRuntimeSpellSlots(member.spell_slots),
    spell_slot_pools: safeArray(cloneCombatProfileValue(member.spell_slot_pools, [])),
    pact_magic: cloneCombatProfileValue(member.pact_magic, null),
    spellcasting_profiles: safeArray(cloneCombatProfileValue(member.spellcasting_profiles || member.spellcasting?.classes, [])),
    class_progression: safeArray(cloneCombatProfileValue(member.class_progression || member.combat_profile?.class_progression, [])),
    hit_dice: safeArray(cloneCombatProfileValue(member.hit_dice || member.combat_profile?.hit_dice, [])),
    spells_meta: cloneCombatProfileValue(member.spells_meta, {}),
    spellcasting: cloneCombatProfileValue(member.spellcasting, {}),
    combat_profile: cloneCombatProfileValue(member.combat_profile, {}),
    attacks_per_action: Math.max(1, safeNumber(member.attacks_per_action ?? member.combat_profile?.attacks_per_action, 1)),
    class_resources: safeArray(cloneCombatProfileValue(member.class_resources || member.combat_profile?.resources, [])),
    class_resources_by_class: cloneCombatProfileValue(member.class_resources_by_class || member.combat_profile?.resources_by_class, {}),
    source_effects: cloneCombatProfileValue(member.source_effects || member.combat_profile?.source_effects, {}),
    item_actions: safeArray(cloneCombatProfileValue(member.item_actions || member.combat_profile?.item_actions, [])),
    item_passives: safeArray(cloneCombatProfileValue(member.item_passives || member.combat_profile?.item_passives, [])),
    lss_compiled: cloneCombatProfileValue(member.lss_compiled, {}),
    lss_readiness: cloneCombatProfileValue(member.lss_readiness || member.combat_profile?.readiness, {}),
    lss_bridge_mode: displayText(member.lss_bridge_mode, member.lss_compiled ? "compiled" : "legacy"),
    features: safeArray(cloneCombatProfileValue(member.features, [])),
    sheet: cloneCombatProfileValue(member.sheet, {}),
    items: safeArray(cloneCombatProfileValue(member.inventory, [])),
    inventory: safeArray(cloneCombatProfileValue(member.inventory, [])),
    equipped_items: safeArray(cloneCombatProfileValue(member.equipped_items, [])),
    buffs: safeArray(cloneCombatProfileValue(member.buffs, [])),
    debuffs: safeArray(cloneCombatProfileValue(member.debuffs, [])),
    resistances: safeArray(cloneCombatProfileValue(member.resistances, [])),
    vulnerabilities: safeArray(cloneCombatProfileValue(member.vulnerabilities, [])),
    immunities: safeArray(cloneCombatProfileValue(member.immunities, [])),
    scene_state: normalizeCombatSceneToken(member, index, "member"),
    turn_resources: makeDefaultTurnResources(safeNumber(member.speed, 30)),
  })).sort((a, b) => safeNumber(b.initiative, 0) - safeNumber(a.initiative, 0));
  table.combat.round = 1;
  table.combat.turn_index = 0;
  table.combat.lair_runtime = { used_by_entry: {}, pending: null };
  resetMasterMonsterRoundResources(table);
  if (table.combat.entries[0]) {
    resetCombatEntryTurnResources(table.combat.entries[0]);
    beginMasterMonsterTurn(table, table.combat.entries[0]);
  }
  // Если вся инициатива начинается ниже 20, действие логова идёт раньше
  // первого обычного хода. При инициативах 20+ окно откроется при пересечении.
  const first = table.combat.entries[0] || null;
  if (first && safeNumber(first.initiative, -999) < 20) {
    const owners = getMasterLairOwners(table, 1);
    enterMasterLairWindow(table, owners, {
      resume_entry_id: first.entry_id,
      resume_index: 0,
      resume_round_delta: 0,
      round: 1,
    });
  }
  emitMasterEvent({ type: "combat", title: "Бой начат", description: `${table.combat.entries.length} участников`, combat_type: "turn" });
  await persistMasterRoom();
  renderMasterRoom();
}

// События локального интерфейса: связываем кнопки с изменениями снимка/журнала и отображением.
function bindMasterRoomActions() {
  const root = getSection("cabinet-masterroom");
  if (!root) return;

  const tableSearch = root.querySelector("#masterRuntimeTableSearch");
  if (tableSearch && tableSearch.dataset.boundTableSearch !== "1") {
    tableSearch.dataset.boundTableSearch = "1";
    tableSearch.addEventListener("input", () => {
      MASTER_ROOM_STATE.searchQuery = tableSearch.value || "";
      renderMasterRoomStable("#masterRuntimeTableSearch");
    });
  }

  const enemySearch = root.querySelector("#masterRuntimeEnemySearch");
  if (enemySearch && enemySearch.dataset.boundBestiarySearch !== "1") {
    enemySearch.dataset.boundBestiarySearch = "1";
    enemySearch.addEventListener("input", () => {
      setBestiarySearchQuery(enemySearch.value || "");
      if (masterRoomBestiarySearchTimer) clearTimeout(masterRoomBestiarySearchTimer);
      masterRoomBestiarySearchTimer = setTimeout(async () => {
        if (!MASTER_ROOM_STATE.ui.bestiaryBridgeLoaded && !MASTER_ROOM_STATE.ui.bestiaryBridgeLoading) {
          try { await loadBestiaryBridgeEntries({ renderWhenDone: false, toast: false }); } catch (_) {}
        }
        refreshBestiaryPickerDom(root);
      }, 180);
    });
  }

  const enemySelect = root.querySelector("#masterRuntimeEnemySelect");
  if (enemySelect && enemySelect.dataset.boundBestiarySelect !== "1") {
    enemySelect.dataset.boundBestiarySelect = "1";
    enemySelect.addEventListener("change", () => {
      MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = enemySelect.value || "";
      refreshBestiaryPickerDom(root);
    });
  }

  const activeJournalTable = getActiveTable();
  const activeJournalCanManage = canManageTable(activeJournalTable);
  const journalSearch = root.querySelector("#masterRuntimeJournalSearch");
  if (journalSearch && journalSearch.dataset.boundJournalSearch !== "1") {
    journalSearch.dataset.boundJournalSearch = "1";
    journalSearch.addEventListener("input", () => {
      MASTER_ROOM_STATE.ui.journalQuery = journalSearch.value || "";
      MASTER_ROOM_STATE.ui.journalVisibleCount = 36;
      if (masterRoomJournalSearchTimer) clearTimeout(masterRoomJournalSearchTimer);
      masterRoomJournalSearchTimer = setTimeout(() => refreshMasterJournalDom(root, activeJournalTable, activeJournalCanManage), 120);
    });
  }
  const journalActor = root.querySelector("#masterRuntimeJournalActor");
  if (journalActor && journalActor.dataset.boundJournalActor !== "1") {
    journalActor.dataset.boundJournalActor = "1";
    journalActor.addEventListener("change", () => {
      MASTER_ROOM_STATE.ui.journalActor = journalActor.value || "all";
      MASTER_ROOM_STATE.ui.journalVisibleCount = 36;
      writeUiState();
      refreshMasterJournalDom(root, activeJournalTable, activeJournalCanManage);
    });
  }
  root.querySelectorAll("[data-master-journal-filter]").forEach((btn) => {
    if (btn.dataset.boundJournalFilter === "1") return;
    btn.dataset.boundJournalFilter = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.journalFilter = btn.dataset.masterJournalFilter || "all";
      MASTER_ROOM_STATE.ui.journalVisibleCount = 36;
      writeUiState();
      refreshMasterJournalDom(root, activeJournalTable, activeJournalCanManage);
    });
  });
  const journalClear = root.querySelector("[data-master-journal-clear]");
  if (journalClear && journalClear.dataset.boundJournalClear !== "1") {
    journalClear.dataset.boundJournalClear = "1";
    journalClear.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.journalFilter = "all";
      MASTER_ROOM_STATE.ui.journalQuery = "";
      MASTER_ROOM_STATE.ui.journalActor = "all";
      MASTER_ROOM_STATE.ui.journalVisibleCount = 36;
      const search = root.querySelector("#masterRuntimeJournalSearch");
      const actor = root.querySelector("#masterRuntimeJournalActor");
      if (search) search.value = "";
      if (actor) actor.value = "all";
      writeUiState();
      refreshMasterJournalDom(root, activeJournalTable, activeJournalCanManage);
    });
  }
  const journalMore = root.querySelector("[data-master-journal-more]");
  if (journalMore && journalMore.dataset.boundJournalMore !== "1") {
    journalMore.dataset.boundJournalMore = "1";
    journalMore.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.journalVisibleCount = Math.max(36, safeNumber(MASTER_ROOM_STATE.ui.journalVisibleCount, 36)) + 36;
      refreshMasterJournalDom(root, activeJournalTable, activeJournalCanManage);
    });
  }
  bindMasterJournalEventRows(root, activeJournalTable, activeJournalCanManage);

  root.querySelectorAll("[data-master-runtime-tab]").forEach((btn) => {
    if (btn.dataset.boundMasterRuntime === "1") return;
    btn.dataset.boundMasterRuntime = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.activeTab = btn.dataset.masterRuntimeTab || "table";
      if (MASTER_ROOM_STATE.activeTab !== "combat") MASTER_ROOM_STATE.ui.gameBoardOpen = false;
      writeUiState();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-tab-shortcut]").forEach((btn) => {
    if (btn.dataset.boundMasterShortcut === "1") return;
    btn.dataset.boundMasterShortcut = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.activeTab = btn.dataset.masterRuntimeTabShortcut || "table";
      if (MASTER_ROOM_STATE.activeTab !== "combat") MASTER_ROOM_STATE.ui.gameBoardOpen = false;
      writeUiState();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-delete-table]").forEach((btn) => {
    if (btn.dataset.boundDeleteMasterTable === "1") return;
    btn.dataset.boundDeleteMasterTable = "1";
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const tableId = btn.dataset.masterRuntimeDeleteTable || "";
      const table = MASTER_ROOM_STATE.tables.find((item) => String(item.id) === String(tableId));
      if (!table) return showToast("Стол не найден");
      if (!canManageTable(table)) return showToast("Удалить стол может только GM или владелец");
      const warning = `Удалить стол «${table.title || "Без названия"}»?\n\nБудут удалены локальная сцена, участники, бой, журнал и заметки этого стола. Отменить действие нельзя.`;
      if (!confirmMasterAction(warning)) return;
      await deleteMasterTable(tableId);
    });
  });

  root.querySelectorAll("[data-master-runtime-table]").forEach((btn) => {
    if (btn.dataset.boundMasterTable === "1") return;
    btn.dataset.boundMasterTable = "1";
    btn.addEventListener("click", () => selectMasterTable(btn.dataset.masterRuntimeTable || ""));
  });

  root.querySelectorAll("[data-master-runtime-note]").forEach((btn) => {
    if (btn.dataset.boundMasterNote === "1") return;
    btn.dataset.boundMasterNote = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.selectedNoteId = btn.getAttribute("aria-expanded") === "true" ? "" : btn.dataset.masterRuntimeNote;
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-event]").forEach((btn) => {
    if (btn.dataset.boundMasterEvent === "1") return;
    btn.dataset.boundMasterEvent = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.selectedEventId = btn.dataset.masterRuntimeEvent || "";
      if (MASTER_ROOM_STATE.activeTab !== "journal") {
        MASTER_ROOM_STATE.activeTab = "journal";
        writeUiState();
        renderMasterRoom();
        return;
      }
      root.querySelectorAll("[data-master-runtime-event]").forEach((row) => row.classList.toggle("active", row === btn));
      const details = root.querySelector("[data-master-journal-details]");
      const table = getActiveTable();
      if (details && table) details.innerHTML = renderMasterJournalDetails(table, canManageTable(table));
    });
  });

  root.querySelectorAll("[data-master-runtime-select-member]").forEach((btn) => {
    if (btn.dataset.boundMasterMember === "1") return;
    btn.dataset.boundMasterMember = "1";
    btn.addEventListener("click", () => {
      MASTER_ROOM_STATE.ui.selectedMemberId = btn.dataset.masterRuntimeSelectMember || "";
      if(btn.closest(".campaign-party")) MASTER_ROOM_STATE.activeTab="party";
      renderMasterRoom();
      const back = root.querySelector("[data-party-return]");
      if (back?.offsetWidth) {
        back.focus({preventScroll:true});
        back.closest("section").scrollIntoView({block:"start"});
      }
    });
  });


  const partyReturn = root.querySelector("[data-party-return]");
  if (partyReturn) partyReturn.onclick = () => {
    const current = root.querySelector('.room-hero[aria-pressed="true"]');
    current?.focus({preventScroll:true});
    current?.scrollIntoView({block:"center"});
  };

  root.querySelectorAll("[data-master-runtime-focus-combatant]").forEach((btn) => {
    if (btn.dataset.boundCombatFocus === "1") return;
    btn.dataset.boundCombatFocus = "1";
    btn.addEventListener("click", () => {
      const table = getActiveTable();
      if (!table) return;
      table.combat = normalizeCombat(table.combat, table);
      const entryId = btn.dataset.masterRuntimeFocusCombatant || "";
      const current = getCurrentCombatEntry(table.combat);
      MASTER_ROOM_STATE.ui.selectedCombatEntryId = entryId;
      if (entryId && String(entryId) !== String(current?.entry_id || "")) {
        MASTER_ROOM_STATE.ui.selectedCombatTargetId = entryId;
        table.combat.target_entry_id = entryId;
      }
      writeUiState();
      renderMasterRoom();
      const selection = root.querySelector('[name="room-turn" data-battle-disclosure="selection"]');
      if (selection) selection.open = true;
    });
  });

  root.querySelectorAll("[data-master-runtime-roll-die]").forEach((btn) => {
    if (btn.dataset.boundMasterDie === "1") return;
    btn.dataset.boundMasterDie = "1";
    btn.addEventListener("click", async () => {
      const table = getActiveTable();
      if (!table) return;
      await addCombatRoll(table, { dice: btn.dataset.masterRuntimeRollDie || "d20", reason: "Быстрый бросок" });
    });
  });

  root.querySelectorAll("[data-master-runtime-member-visibility]").forEach((select) => {
    if (select.dataset.boundVisibility === "1") return;
    select.dataset.boundVisibility = "1";
    select.addEventListener("change", async () => {
      const table = getActiveTable();
      const member = safeArray(table?.members).find((item) => String(item.id) === String(select.dataset.masterRuntimeMemberVisibility));
      if (!member) return;
      member.visibility = { ...DEFAULT_VISIBILITY, ...(member.visibility || {}) };
      member.visibility[select.dataset.visibilityKey || "sheet"] = select.value;
      await persistMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-access]").forEach((select) => {
    if (select.dataset.boundAccess === "1") return;
    select.dataset.boundAccess = "1";
    select.addEventListener("change", async () => {
      const table = getActiveTable();
      if (!table) return;
      table.access[select.dataset.masterRuntimeAccess || "scene"] = select.value;
      await persistMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-scene-entry-field]").forEach((field) => {
    if (field.dataset.boundSceneField === "1") return;
    field.dataset.boundSceneField = "1";
    field.addEventListener("change", async () => {
      const table = getActiveTable();
      if (!table) return;
      table.combat = normalizeCombat(table.combat, table);
      const entry = safeArray(table.combat.entries).find((item) => String(item.entry_id) === String(field.dataset.entryId || ""));
      if (!entry) return;
      const scene = normalizeCombatScene(table.combat.scene, table);
      entry.scene_state = snapScenePosition(normalizeCombatSceneToken(entry, 0, entry.type), scene);
      const key = field.dataset.masterRuntimeSceneEntryField || "x";
      if (["x", "y", "z"].includes(key)) {
        const candidate = snapScenePosition({ ...entry.scene_state, [key]: safeNumber(field.value, entry.scene_state[key] || 0) }, scene);
        const collision = findCombatSceneCollision(table.combat.entries, entry, candidate, scene);
        if (collision) {
          showToast(`Клетка занята: ${collision.name || "другой участник"}`);
          renderMasterRoom();
          return;
        }
        entry.scene_state = candidate;
      } else {
        entry.scene_state[key] = field.value;
      }
      await persistMasterRoom();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-scene-entry-visible]").forEach((field) => {
    if (field.dataset.boundSceneVisible === "1") return;
    field.dataset.boundSceneVisible = "1";
    field.addEventListener("change", async () => {
      const table = getActiveTable();
      if (!table) return;
      table.combat = normalizeCombat(table.combat, table);
      const entry = safeArray(table.combat.entries).find((item) => String(item.entry_id) === String(field.dataset.masterRuntimeSceneEntryVisible || ""));
      if (!entry) return;
      entry.scene_state = normalizeCombatSceneToken(entry, 0, entry.type);
      entry.scene_state.visible_to_players = Boolean(field.checked);
      entry.scene_state.hidden = !field.checked;
      await persistMasterRoom();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-remove-member]").forEach((btn) => {
    if (btn.dataset.boundRemoveMember === "1") return;
    btn.dataset.boundRemoveMember = "1";
    btn.addEventListener("click", async () => {
      const table = getActiveTable();
      if (!table) return;
      table.members = safeArray(table.members).filter((member) => String(member.id) !== String(btn.dataset.masterRuntimeRemoveMember));
      await persistMasterRoom();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-remove-trader]").forEach((btn) => {
    if (btn.dataset.boundRemoveTrader === "1") return;
    btn.dataset.boundRemoveTrader = "1";
    btn.addEventListener("click", async () => {
      const table = getActiveTable();
      if (!table) return;
      table.traders = safeArray(table.traders).filter((trader) => String(trader.id) !== String(btn.dataset.masterRuntimeRemoveTrader));
      await persistMasterRoom();
      renderMasterRoom();
    });
  });


  root.querySelectorAll('[data-master-runtime-action="move-combat-token"]').forEach((btn) => {
    if (btn.dataset.boundMovePreview === "1") return;
    btn.dataset.boundMovePreview = "1";
    const showPreview = () => {
      const table = getActiveTable();
      if (!table) return;
      const distance = safeNumber(root.querySelector("#masterRuntimeMoveDistance")?.value, table.combat?.scene?.grid_size_ft || 5);
      const freeMove = Boolean(root.querySelector("#masterRuntimeMoveFree")?.checked);
      const preview = buildMovementPreview(table, {
        entryId: btn.dataset.entryId || "",
        direction: btn.dataset.moveDir || "e",
        distance,
        freeMove,
      });
      updateMovementPreviewDom(root, preview);
    };
    btn.addEventListener("mouseenter", showPreview);
    btn.addEventListener("focus", showPreview);
    btn.addEventListener("mouseleave", () => clearMovementPreviewDom(root));
    btn.addEventListener("blur", () => clearMovementPreviewDom(root));
  });

  const combatSetupDetails = root.querySelector("[data-master-runtime-combat-setup]");
  if (combatSetupDetails && combatSetupDetails.dataset.boundCombatSetup !== "1") {
    combatSetupDetails.dataset.boundCombatSetup = "1";
    combatSetupDetails.addEventListener("toggle", () => {
      MASTER_ROOM_STATE.ui.combatSetupOpen = Boolean(combatSetupDetails.open);
      writeUiState();
    });
  }

  bindGameBoardEditor(root);

  const visionRadius = root.querySelector("[data-master-runtime-vision-radius]");
  visionRadius?.addEventListener("change", async () => {
    const table = getActiveTable();
    if (!table || !canManageTable(table)) return;
    if (!visionRadius.checkValidity() || !Number.isFinite(visionRadius.valueAsNumber)) {
      visionRadius.value = table.combat.scene.vision_radius_ft;
      return;
    }
    const scene = normalizeCombatScene({ ...table.combat.scene, vision_radius_ft: visionRadius.valueAsNumber }, table);
    table.combat.scene = scene;
    table.scene_state = scene;
    await persistMasterRoom();
    renderMasterRoom();
  });

  root.querySelectorAll("[data-master-runtime-vision-observer]").forEach((select) => {
    if (select.dataset.boundVisionObserver === "1") return;
    select.dataset.boundVisionObserver = "1";
    select.addEventListener("change", () => {
      MASTER_ROOM_STATE.ui.gameBoardVisionMode = "token";
      MASTER_ROOM_STATE.ui.gameBoardVisionObserverId = select.value || "";
      writeUiState();
      renderMasterRoom();
    });
  });

  root.querySelectorAll("[data-master-runtime-action]").forEach((btn) => {
    if (btn.dataset.boundMasterAction === "1") return;
    btn.dataset.boundMasterAction = "1";
    btn.addEventListener("click", async () => {
      const action = btn.dataset.masterRuntimeAction || "";
      const table = getActiveTable();
      if (action === "toggle-local-view" && ownsLocalTable(table)) {
        localViews.set(table, !canManageTable(table));
        MASTER_ROOM_STATE.activeTab = "table";
        Object.assign(MASTER_ROOM_STATE.ui, {gameBoardOpen:false, combatSetupOpen:false, editingScene:null, selectedNoteId:"", selectedMemberId:""});
        renderMasterRoom();
        return;
      }
      if (action === "set-game-board-vision-mode") {
        MASTER_ROOM_STATE.ui.gameBoardVisionMode = btn.dataset.visionMode === "token" ? "token" : "gm";
        if (MASTER_ROOM_STATE.ui.gameBoardVisionMode === "token" && !MASTER_ROOM_STATE.ui.gameBoardVisionObserverId) {
          MASTER_ROOM_STATE.ui.gameBoardVisionObserverId = getGameBoardVisionObserver(table?.combat || {}, canManageTable(table))?.entry_id || "";
        }
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "set-game-board-tool") {
        MASTER_ROOM_STATE.ui.gameBoardTool = btn.dataset.boardTool || "select";
        MASTER_ROOM_STATE.ui.gameBoardDraft = null;
        renderMasterRoom();
        return;
      }
      if (action === "clear-game-board-draft") {
        MASTER_ROOM_STATE.ui.gameBoardDraft = null;
        renderMasterRoom();
        return;
      }
      if(action==="edit-scene-object" && table){
        editSceneObject(table,btn.dataset.sceneObjectType,btn.dataset.sceneObjectId);
        return;
      }
      if (action === "remove-scene-object" && table) {
        table.combat = normalizeCombat(table.combat, table);
        const scene = normalizeCombatScene(table.combat.scene, table);
        removeSceneObjectById(scene, btn.dataset.sceneObjectType || "", btn.dataset.sceneObjectId || "");
        table.combat.scene = scene;
        table.scene_state = scene;
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "clear-scene-geometry" && table) {
        if (!confirmMasterAction("Удалить все стены, укрытия, источники света и зоны тьмы с текущей сцены?")) return;
        table.combat = normalizeCombat(table.combat, table);
        table.combat.scene = normalizeCombatScene({ ...table.combat.scene, walls: [], obstacles: [], light_sources: [], zones: [] }, table);
        table.scene_state = table.combat.scene;
        MASTER_ROOM_STATE.ui.gameBoardDraft = null;
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "open-game-board" || action === "edit-room-map") {
        if (action === "edit-room-map" && !canManageTable(table)) return;
        MASTER_ROOM_STATE.ui.editingScene=(btn.closest(".campaign-scene") || action === "edit-room-map") && canManageTable(table) ? table.id : null;
        MASTER_ROOM_STATE.ui.gameBoardTool="select";
        MASTER_ROOM_STATE.activeTab = "combat";
        MASTER_ROOM_STATE.ui.combatSetupOpen = false;
        MASTER_ROOM_STATE.ui.gameBoardOpen = true;
        MASTER_ROOM_STATE.ui.gameBoardDraft = null;
        if (!MASTER_ROOM_STATE.ui.gameBoardVisionObserverId && table) {
          MASTER_ROOM_STATE.ui.gameBoardVisionObserverId = getGameBoardVisionObserver(table.combat || {}, canManageTable(table))?.entry_id || "";
        }
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "close-game-board") {
        MASTER_ROOM_STATE.ui.gameBoardOpen = false;
        MASTER_ROOM_STATE.ui.gameBoardDraft = null;
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "open-combat-setup") {
        MASTER_ROOM_STATE.ui.gameBoardTool="select";
        MASTER_ROOM_STATE.ui.gameBoardDraft=null;
        MASTER_ROOM_STATE.ui.editingScene=null;
        MASTER_ROOM_STATE.activeTab = "combat";
        MASTER_ROOM_STATE.ui.gameBoardOpen = false;
        MASTER_ROOM_STATE.ui.combatSetupOpen = true;
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "open-table") {
        MASTER_ROOM_STATE.ui.gameBoardTool="select";
        MASTER_ROOM_STATE.ui.gameBoardOpen=false;
        MASTER_ROOM_STATE.ui.gameBoardDraft=null;
        MASTER_ROOM_STATE.ui.editingScene=null;
        MASTER_ROOM_STATE.activeTab = "table";
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "open-journal") {
        MASTER_ROOM_STATE.activeTab = "journal";
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "exit-to-cabinet") {
        switchToCabinetTab("myaccount");
        return;
      }
      if (action === "back-to-table-list") {
        MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_LOBBY_ID;
        MASTER_ROOM_STATE.activeTab = "table";
        MASTER_ROOM_STATE.ui.diceDrawerOpen = false;
        MASTER_ROOM_STATE.ui.gameBoardOpen = false;
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "exit-to-dashboard") {
        MASTER_ROOM_STATE.activeTableId = MASTER_ROOM_LOBBY_ID;
        MASTER_ROOM_STATE.activeTab = "table";
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "open-inventory") {
        openCabinetTarget("inventory", "инвентарь");
        return;
      }
      if (action === "open-map") {
        openCabinetTarget("map", "карту");
        return;
      }
      if (action === "open-lss") {
        openCabinetTarget("lss", "LSS");
        return;
      }
      if (action === "toggle-dice-drawer") {
        MASTER_ROOM_STATE.ui.diceDrawerOpen = !MASTER_ROOM_STATE.ui.diceDrawerOpen;
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "clear-table-search") {
        MASTER_ROOM_STATE.searchQuery = "";
        renderMasterRoom();
        return;
      }
      if (action === "toggle-create") {
        MASTER_ROOM_STATE.ui.createOpen = !MASTER_ROOM_STATE.ui.createOpen;
        renderMasterRoom();
      }
      if (action === "toggle-quick-actions") {
        MASTER_ROOM_STATE.ui.quickActionsOpen = !MASTER_ROOM_STATE.ui.quickActionsOpen;
        writeUiState();
        renderMasterRoom();
      }
      if (action === "quick-create-table") {
        await createMasterTable({ title: "Новый стол", campaign: "Кампания", scene: "Стартовая сцена" });
      }
      if (action === "create-table") {
        await createMasterTable({
          title: trimText(root.querySelector("#masterRuntimeCreateTitle")?.value || ""),
          campaign: trimText(root.querySelector("#masterRuntimeCreateCampaign")?.value || ""),
          scene: trimText(root.querySelector("#masterRuntimeCreateScene")?.value || ""),
          token: trimText(root.querySelector("#masterRuntimeCreateToken")?.value || ""),
          scene_description: trimText(root.querySelector("#masterRuntimeCreateDescription")?.value || ""),
        });
      }
      if (action === "create-shared-table") {
        const title = trimText(root.querySelector("#masterRuntimeSharedTitle")?.value || "");
        if (!title) return showToast("Введи название общего стола");
        btn.disabled = true;
        const created = await apiWrite("/gm/tables", { title, shared_battle: true, scene_preset: root.querySelector("#shared-start-map")?.value || "river-fort" }, ["POST"]);
        btn.disabled = false;
        if (!created?.table) return showToast("Не получилось создать общий стол");
        openSharedTable(created.table);
        return;
      }
      if (action === "join-table") {
        const token = trimText(root.querySelector("#masterRuntimeJoinToken")?.value || MASTER_ROOM_STATE.joinToken || "").toUpperCase();
        if (!token) return showToast("Введи код стола");
        const found = MASTER_ROOM_STATE.tables.find((item) => String(item.token).toUpperCase() === token);
        if (found?.sharedCombatId) {
          selectMasterTable(found.id);
          return;
        }
        if (!found) {
          if (!getToken()) return showToast("Войди в аккаунт, чтобы присоединиться к общему столу");
          btn.disabled = true;
          const response = await fetch("/gm/tables/join", {
            method: "POST", headers: getHeaders(true), body: JSON.stringify({ token }),
          }).catch(() => null);
          btn.disabled = false;
          const joined = await response?.json().catch(() => null);
          if (!response?.ok || !joined?.table) {
            return showToast(typeof joined?.detail === "string" ? joined.detail : "Не получилось войти в общий стол");
          }
          openSharedTable(joined.table);
          return;
        }
        ensureCurrentUserInTable(found);
        MASTER_ROOM_STATE.activeTableId = found.id;
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "save-scene" && table) {
        table.title = trimText(root.querySelector("#masterRuntimeSceneTitle")?.value || table.title);
        table.scene = trimText(root.querySelector("#masterRuntimeSceneName")?.value || table.scene);
        table.scene_description = trimText(root.querySelector("#masterRuntimeSceneDescription")?.value ?? table.scene_description);
        table.updated_at = new Date().toISOString();
        emitMasterEvent({ type: "table", title: "Сцена обновлена", description: table.scene });
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "add-current-user" && table) {
        ensureCurrentUserInTable(table);
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "add-manual-member" && table) {
        const name = prompt("Имя игрока", "Новый игрок");
        if (!name) return;
        table.members.push(normalizeMembers([{ nickname: name, selected_character_name: name }])[0]);
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "sync-member-lss" && table) {
        const member = safeArray(table.members).find((item) => String(item.id) === String(btn.dataset.memberId));
        if (!member) return;
        const localSnapshot = getLssSnapshot();
        const fingerprint = buildMasterProfileFingerprint(localSnapshot);
        const duplicates = safeArray(table.members).filter((item) => String(item.id) !== String(member.id) && String(item.profile_fingerprint || "") === String(fingerprint));
        if (duplicates.length) {
          const names = duplicates.map((item) => displayText(item.selected_character_name || item.nickname, "Персонаж")).join(", ");
          if (!confirmMasterAction(`Этот же снимок LSS уже закреплён за: ${names}.

Связать его ещё и с ${displayText(member.selected_character_name || member.nickname, "участником")}? Для теста это разрешено, но аудит партии пометит дубликат.`)) return;
        }
        applyLssSnapshotToMember(member, localSnapshot);
        emitMasterEvent({ type: "party", title: "Профиль LSS закреплён", description: `${member.selected_character_name || member.nickname} • ${member.profile_fingerprint}`, scope: "gm" });
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "add-trader" && table) {
        const knownId = root.querySelector("#masterRuntimeTraderSelect")?.value || "";
        const customName = trimText(root.querySelector("#masterRuntimeTraderCustom")?.value || "");
        const known = getKnownTraders().find((trader) => String(trader.id) === String(knownId));
        const payload = known
          ? { ...known, source_id: known.id, scene: known.scene || table.scene }
          : { name: customName, type: "Торговец", scene: table.scene };
        if (!payload.name) return showToast("Выбери торговца или введи имя временного NPC");
        table.traders.push(normalizeTraders([payload])[0]);
        emitMasterEvent({ type: "table", title: "Торговец добавлен к столу", description: payload.name });
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "create-custom-grant-item") {
        const input = root.querySelector("#masterRuntimeGrantItem");
        const name = prompt("Название кастомного предмета", input?.value || "Кастомный предмет");
        if (input && name) input.value = name;
        return;
      }
      if (action === "grant-reward" && table) {
        const memberId = root.querySelector("#masterRuntimeGrantTarget")?.value || "";
        const member = safeArray(table.members).find((item) => String(item.id) === String(memberId));
        const knownItemId = root.querySelector("#masterRuntimeGrantKnownItem")?.value || "";
        const knownItem = getKnownInventoryItems().find((item) => String(item.id) === String(knownItemId));
        const itemName = trimText(root.querySelector("#masterRuntimeGrantItem")?.value || "") || knownItem?.name || "";
        const qty = safeNumber(root.querySelector("#masterRuntimeGrantQty")?.value, 1);
        const gold = safeNumber(root.querySelector("#masterRuntimeGrantGold")?.value, 0);
        const reason = trimText(root.querySelector("#masterRuntimeGrantReason")?.value || "");
        if (!itemName && !gold) return showToast("Выбери предмет, создай кастомный предмет или укажи золото");
        const grant = normalizeGrants([{ target_member_id: memberId, target_name: member?.selected_character_name || member?.nickname || "", item_name: itemName, quantity: qty, gold, reason }])[0];
        table.grants = [grant, ...safeArray(table.grants)];
        emitMasterEvent({ type: "grant", title: "GM выдал награду", description: itemName || `${gold} золота`, actor: getCurrentUser()?.nickname || "GM" });
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "add-note" && table) {
        await addMasterNote(table);
        return;
      }
      if (action === "select-bestiary-monster") {
        MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = btn.dataset.bestiaryId || "";
        refreshBestiaryPickerDom(root);
        return;
      }
      if (action === "refresh-bestiary-pool") {
        await loadBestiaryBridgeEntries({ renderWhenDone: false, toast: true });
        showToast(`Пул Бестиария: ${getKnownMonsterEntries().length} монстров`);
        refreshBestiaryPickerDom(root);
        return;
      }

      if (action === "set-combat-selected" && table) {
        MASTER_ROOM_STATE.ui.selectedCombatEntryId = btn.dataset.entryId || "";
        writeUiState();
        renderMasterRoom();
        return;
      }
      if (action === "set-combat-target" && table) {
        table.combat = normalizeCombat(table.combat, table);
        MASTER_ROOM_STATE.ui.selectedCombatTargetId = btn.dataset.entryId || "";
        MASTER_ROOM_STATE.ui.selectedCombatEntryId = btn.dataset.entryId || MASTER_ROOM_STATE.ui.selectedCombatEntryId || "";
        table.combat.target_entry_id = MASTER_ROOM_STATE.ui.selectedCombatTargetId;
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "set-combat-turn-entry" && table) {
        table.combat = normalizeCombat(table.combat, table);
        const entryId = btn.dataset.entryId || "";
        const index = safeArray(table.combat.entries).findIndex((entry) => String(entry.entry_id || "") === String(entryId));
        if (index < 0) return;
        table.combat.turn_index = index;
        MASTER_ROOM_STATE.ui.selectedCombatEntryId = entryId;
        if (table.combat.entries[index]) resetCombatEntryTurnResources(table.combat.entries[index]);
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "combat-move-maneuver" && table) {
        const maneuverLabel = btn.textContent?.trim() || "манёвр";
        if (!confirmMasterAction(`Подтвердить манёвр?\n\n${maneuverLabel}`)) return;
        await applyCombatMovementManeuver(table, {
          entryId: btn.dataset.entryId || "",
          maneuver: btn.dataset.moveManeuver || "",
        });
        return;
      }
      if (action === "move-combat-token" && table) {
        const distance = safeNumber(root.querySelector("#masterRuntimeMoveDistance")?.value, table.combat?.scene?.grid_size_ft || 5);
        const freeMove = Boolean(root.querySelector("#masterRuntimeMoveFree")?.checked);
        const preview = buildMovementPreview(table, {
          entryId: btn.dataset.entryId || "",
          direction: btn.dataset.moveDir || "e",
          distance,
          freeMove,
        });
        updateMovementPreviewDom(root, preview);
        if (!preview) return;
        if (!preview.ok) {
          showToast(preview.message);
          return;
        }
        if (!confirmMovementPreview(preview)) return;
        clearMovementPreviewDom(root);
        await enqueueMasterCombatMutation(() => moveCombatToken(table, {
          entryId: btn.dataset.entryId || "",
          direction: btn.dataset.moveDir || "e",
          distance,
          freeMove,
        }));
        return;
      }
      if (action === "seed-combat-scene" && table) {
        await seedCombatScene(table);
        return;
      }
      if (action === "save-combat-scene" && table) {
        table.combat = normalizeCombat(table.combat, table);
        const nextScene = normalizeCombatScene({
          ...table.combat.scene,
          map_name: trimText(root.querySelector("#masterRuntimeCombatSceneMapName")?.value || table.combat.scene?.map_name || table.scene),
          width: safeNumber(root.querySelector("#masterRuntimeCombatSceneWidth")?.value, table.combat.scene?.width || 120),
          height: safeNumber(root.querySelector("#masterRuntimeCombatSceneHeight")?.value, table.combat.scene?.height || 80),
          grid_size_ft: safeNumber(root.querySelector("#masterRuntimeCombatSceneGrid")?.value, table.combat.scene?.grid_size_ft || 5),
          light: trimText(root.querySelector("#masterRuntimeCombatSceneLight")?.value || table.combat.scene?.light || "обычное освещение"),
          terrain: trimText(root.querySelector("#masterRuntimeCombatSceneTerrain")?.value || table.combat.scene?.terrain || "обычная поверхность"),
          visibility_mode: root.querySelector("#masterRuntimeCombatSceneVisibility")?.value || table.combat.scene?.visibility_mode || "party",
        }, table);
        table.combat.scene = nextScene;
        table.scene_state = nextScene;
        const placedEntries = [];
        table.combat.entries = safeArray(table.combat.entries).map((entry, index) => {
          const desired = snapScenePosition(normalizeCombatSceneToken(entry, index, entry.type), nextScene);
          entry.scene_state = findNearestFreeScenePosition(placedEntries, entry, desired, nextScene);
          placedEntries.push(entry);
          return entry;
        });
        emitMasterEvent({ type: "combat", title: "Карта сцены обновлена", description: `${nextScene.map_name}: ${nextScene.width}×${nextScene.height} фт., клетка ${nextScene.grid_size_ft} фт. • токены привязаны к сетке`, combat_type: "scene" });
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "center-combat-token" && table) {
        table.combat = normalizeCombat(table.combat, table);
        const scene = normalizeCombatScene(table.combat.scene, table);
        const entry = safeArray(table.combat.entries).find((item) => String(item.entry_id) === String(btn.dataset.entryId || ""));
        if (!entry) return;
        entry.scene_state = normalizeCombatSceneToken(entry, 0, entry.type);
        entry.scene_state = findNearestFreeScenePosition(
          table.combat.entries,
          entry,
          { ...entry.scene_state, x: scene.width / 2, y: scene.height / 2, z: 0 },
          scene,
        );
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "start-combat" && table) {
        MASTER_ROOM_STATE.ui.combatSetupOpen = false;
        writeUiState();
        await startCombat(table);
        return;
      }
      if (action === "open-combat" && table) {
        MASTER_ROOM_STATE.activeTab = "combat";
        await startCombat(table);
      }
      if (action === "open-bestiary-pool") {
        MASTER_ROOM_STATE.activeTab = "combat";
        MASTER_ROOM_STATE.ui.combatSetupOpen = true;
        writeUiState();
        queueBestiaryBridgeLoad({ focusSelector: "#masterRuntimeEnemySearch" });
        renderMasterRoomStable("#masterRuntimeEnemySearch");
        setTimeout(() => {
          const input = getSection("cabinet-masterroom")?.querySelector("#masterRuntimeEnemySearch");
          const group = input?.closest("details");
          if (group) group.open = true;
          try { input?.focus({ preventScroll: true }); } catch (_) {}
        }, 30);
        return;
      }
      if (action === "open-bestiary") {
        openCabinetTarget("bestiari", "Бестиарий");
        return;
      }
      if (action === "add-selected-enemy" && table) {
        const selectedId = root.querySelector("#masterRuntimeEnemySelect")?.value || MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId || "";
        const monsters = filterMonsterEntries(getKnownMonsterEntries());
        const entry = monsters.find((item, index) => String(getBestiaryEntryId(item, index)) === String(selectedId)) || monsters[0];
        if (!entry) return showToast("Выбери монстра из Бестиария");
        const summary = buildBestiaryCombatSummary(entry);
        if (!confirmMasterAction(`Добавить монстра из Бестиария?\n\n${summary.name || "Монстр"}\nКД ${summary.ac || "—"} • HP ${summary.hp || "—"} • скорость ${summary.speed || "—"} фт.`)) return;
        table.combat = normalizeCombat(table.combat, table);
        const enemy = bestiaryEntryToCombatEnemy(entry);
        enemy.name = makeCombatCloneName(table, enemy.name, enemy.bestiary_id || summary.id);
        const scene = normalizeCombatScene(table.combat.scene, table);
        const desired = normalizeCombatSceneToken(enemy, table.combat.entries.length, enemy.type);
        enemy.scene_state = findNearestFreeScenePosition(table.combat.entries, enemy, desired, scene);
        const currentEntryIdBeforeSort = table.combat.entries[table.combat.turn_index]?.entry_id || "";
        table.combat.entries.push(enemy);
        table.combat.entries.sort((a, b) => safeNumber(b.initiative, 0) - safeNumber(a.initiative, 0));
        if (currentEntryIdBeforeSort) {
          const currentIndexAfterSort = table.combat.entries.findIndex((item) => String(item.entry_id) === String(currentEntryIdBeforeSort));
          if (currentIndexAfterSort >= 0) table.combat.turn_index = currentIndexAfterSort;
        }
        setMasterMonsterResources(enemy, getMasterMonsterResources(enemy));
        table.combat.active = true;
        MASTER_ROOM_STATE.ui.selectedBestiaryMonsterId = getBestiaryEntryId(entry);
        MASTER_ROOM_STATE.ui.combatSetupOpen = false;
        writeUiState();
        emitMasterEvent({ type: "combat", title: "Монстр из Бестиария", description: `${enemy.name}: КД ${enemy.ac}, HP ${enemy.hp_max}, скорость ${enemy.speed} фт.`, combat_type: "spawn" });
        await persistMasterRoom();
        renderMasterRoom();
        return;
      }
      if (action === "add-enemy" && table) await addEnemy(table);
      if (action === "clear-combat-log" && table) {
        table.combat = normalizeCombat(table.combat, table);
        table.combat.log = [];
        await persistMasterRoom();
        renderMasterRoom();
      }
      if (action === "save-access" && table) {
        emitMasterEvent({ type: "access", title: "Доступы обновлены", description: "Правила видимости сохранены" });
        await persistMasterRoom();
        showToast("Доступы сохранены");
      }
    });
  });
}


function applyLssSnapshotToCombatEntry(entry, lss = getLssSnapshot()) {
  if (!entry || !lss) return entry;
  const memberId = String(entry.membership_id || String(entry.entry_id || "").replace(/^member:/, "") || "unbound");
  const isolated = isolateMasterLssSnapshotForMember(lss, memberId);
  const preserve = {
    hp_current: entry.hp_current,
    hp_max: entry.hp_max,
    temp_hp: entry.temp_hp,
    scene_state: cloneCombatProfileValue(entry.scene_state, {}),
    turn_resources: cloneCombatProfileValue(entry.turn_resources, {}),
    turn_flags: cloneCombatProfileValue(entry.turn_flags, {}),
    status: entry.status,
    conditions: safeArray(cloneCombatProfileValue(entry.conditions, [])),
  };
  entry.profile_binding_id = isolated.profile_binding_id;
  entry.profile_character_id = isolated.profile_character_id;
  entry.profile_fingerprint = isolated.profile_fingerprint;
  entry.profile_revision = isolated.profile_revision;
  entry.profile_owner_user_id = isolated.profile_owner_user_id;
  entry.name = isolated.name || entry.name;
  entry.class_name = isolated.class_name || entry.class_name;
  entry.subclass = isolated.subclass || entry.subclass;
  entry.race = isolated.race || entry.race;
  entry.subrace = isolated.subrace || entry.subrace;
  entry.background = isolated.background || entry.background;
  entry.level = isolated.level || entry.level;
  entry.portrait_url = isolated.portrait_url || entry.portrait_url;
  entry.ac = isolated.ac;
  entry.speed = isolated.speed;
  entry.initiative = isolated.initiative;
  entry.proficiency_bonus = isolated.proficiency_bonus;
  entry.abilities = cloneCombatProfileValue(isolated.abilities, {});
  entry.saves = cloneCombatProfileValue(isolated.saves, {});
  entry.skills = cloneCombatProfileValue(isolated.skills, {});
  entry.attacks = safeArray(cloneCombatProfileValue(isolated.attacks, []));
  entry.spells = sanitizeMasterCombatSpellCollection(cloneCombatProfileValue(isolated.spells, []));
  entry.spell_slots = normalizeMasterRuntimeSpellSlots(cloneCombatProfileValue(isolated.spell_slots, []));
  entry.spell_slot_pools = safeArray(cloneCombatProfileValue(isolated.spell_slot_pools, []));
  entry.pact_magic = cloneCombatProfileValue(isolated.pact_magic, null);
  entry.spellcasting_profiles = safeArray(cloneCombatProfileValue(isolated.spellcasting_profiles, []));
  entry.class_progression = safeArray(cloneCombatProfileValue(isolated.class_progression, []));
  entry.hit_dice = safeArray(cloneCombatProfileValue(isolated.hit_dice, []));
  entry.spells_meta = cloneCombatProfileValue(isolated.spells_meta, {});
  entry.spellcasting = cloneCombatProfileValue(isolated.spellcasting, {});
  entry.combat_profile = cloneCombatProfileValue(isolated.combat_profile, {});
  entry.attacks_per_action = Math.max(1, safeNumber(isolated.attacks_per_action, 1));
  entry.class_resources = safeArray(cloneCombatProfileValue(isolated.class_resources, []));
  entry.class_resources_by_class = cloneCombatProfileValue(isolated.class_resources_by_class, {});
  entry.source_effects = cloneCombatProfileValue(isolated.source_effects, {});
  entry.item_actions = safeArray(cloneCombatProfileValue(isolated.item_actions, []));
  entry.item_passives = safeArray(cloneCombatProfileValue(isolated.item_passives, []));
  entry.lss_compiled = cloneCombatProfileValue(isolated.lss_compiled, {});
  entry.lss_readiness = cloneCombatProfileValue(isolated.lss_readiness, {});
  entry.lss_bridge_mode = displayText(isolated.lss_bridge_mode, "legacy");
  entry.features = safeArray(cloneCombatProfileValue(isolated.features, []));
  entry.inventory = safeArray(cloneCombatProfileValue(isolated.inventory, []));
  entry.equipped_items = safeArray(cloneCombatProfileValue(isolated.equipped_items, []));
  entry.buffs = safeArray(cloneCombatProfileValue(isolated.buffs, []));
  entry.debuffs = safeArray(cloneCombatProfileValue(isolated.debuffs, []));
  entry.resistances = safeArray(cloneCombatProfileValue(isolated.resistances, []));
  entry.vulnerabilities = safeArray(cloneCombatProfileValue(isolated.vulnerabilities, []));
  entry.immunities = safeArray(cloneCombatProfileValue(isolated.immunities, []));
  entry.sheet = cloneCombatProfileValue(isolated.sheet, {});
  Object.assign(entry, preserve);
  return entry;
}

async function syncActiveMasterRoomLssRuntime(options = {}) {
  const table = getActiveTable();
  if (!table) return;
  const member = getCurrentMember(table);
  if (!member) return;
  const lss = getLssSnapshot();
  if (!lss?.name && !safeArray(lss?.spells).length) return;
  if (!canAutoSyncMasterLssMember(member, lss)) return;
  applyLssSnapshotToMember(member, lss);
  table.combat = normalizeCombat(table.combat, table);
  const ownEntry = safeArray(table.combat.entries).find((entry) => String(entry.membership_id || "") === String(member.id || ""));
  if (ownEntry) applyLssSnapshotToCombatEntry(ownEntry, lss);
  if (options.persist !== false) await persistMasterRoom();
  if (options.render !== false) renderMasterRoomStable();
}

function bindMasterRoomLssRuntimeBridge() {
  if (masterRoomLssBridgeBound || typeof window === "undefined") return;
  masterRoomLssBridgeBound = true;
  window.addEventListener("dnd:lss:updated", () => {
    if (masterRoomLssBridgeTimer) clearTimeout(masterRoomLssBridgeTimer);
    masterRoomLssBridgeTimer = setTimeout(() => {
      syncActiveMasterRoomLssRuntime({ persist: true, render: MASTER_ROOM_STATE.activeTab === "combat" }).catch(() => {});
    }, 120);
  });
}

export async function initMasterRoom() {
  bindMasterRoomLssRuntimeBridge();
  await loadMasterRoom();
  await syncActiveMasterRoomLssRuntime({ persist: false, render: false });
  renderMasterRoom();
}

window.masterRoomModule = {
  version: MASTER_ROOM_VERSION,
  compileBestiaryCombatContract: (entry) => buildBestiaryCombatSummary(entry),
  auditPartyProfileIsolation: () => getMasterPartyProfileDiagnostics(getActiveTable()),
  loadMasterRoom,
  renderMasterRoom,
  saveMasterRoom,
  initMasterRoom,
  getMasterRoomData,
  setMasterRoomData,
  clearMasterRoomData,
  createMasterTable,
  deleteMasterTable,
  selectMasterTable,
};
