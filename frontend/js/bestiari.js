// Bestiari / Энциклопедия D&D Trader
// - local-first база знаний по монстрам, богам, лору, механикам,
//   заклинаниям, предметам, классам, монстрам и прочим сущностям D&D
// - подготовлено под загрузку JSON / API, включая preserve-first бестиарий DnD.su
// - подробные карточки, кнопка полного описания и полного статблока

import { skillText, ruleLabel, ruleText, confirmedDamageTypes } from "./modules/ruleGlossary.js";
import { realmHistory } from "./realm-history.js";

const BESTIARI_STATE = {
  historyOrder: "early",
  detailOpen: false,
  loaded: false,
  source: "empty",
  role: "player",
  query: "",
  category: "all",
  loreTopic: "",
  itemGroup: "",
  itemRarity: "",
  itemList: false,
  monsterList: false,
  spellList: false,
  catalogOrder: "mixed",
  placeWorld: "", placeRegion: "", placeType: "",
  conditionTopic: "", ruleGroup: "",
  featTopic: "", featSource: "", featRequirement: "",
  factionList: false, factionGroup: "", factionScope: "",
  godList: false, godPantheon: "", godDomain: "", godAlignment: "", godSphere: "",
  spellFiltersOpen: false,
  spellLevelFilter: "", spellSchool: "", spellClass: "", spellSource: "",
  spellFocus: false, spellRitual: false,
  monsterType: "", monsterSize: "", monsterCr: "",
  selectedId: "",
  entries: [],
  showFullDescription: false,
  editorOpen: false,
  importOpen: false,
  editorMode: "create",
  draft: null,
  sidebarScrollTop: 0,
  detailScrollTop: 0,
  modalScrollTop: 0,
  searchRenderTimer: null,
  loadingPromise: null,
  // Ленивая загрузка seed-данных по разделам.
  // Справочник больше не тянет монстров/предметы/заклинания на холодном старте.
  loadedSeedCategories: new Set(),
  loadingSeedCategories: new Set(),
  seedCategoryPromises: new Map(),
  allSeedCategoriesLoaded: false,
};

// Быстрые настройки производительности энциклопедии.
// Не рендерим тысячи строк списка за один ввод: это убирает лаг и потерю фокуса поиска.
const BESTIARI_PAGE_SIZE = 30;
const BESTIARI_SEARCH_RENDER_DELAY_MS = 220;
// На холодном старте подтягиваем только лёгкие и часто нужные разделы.
// Тяжёлые монстры/предметы/заклинания грузятся при открытии раздела или поиске.
const BESTIARI_INITIAL_LAZY_CATEGORIES = ["classes", "races", "backgrounds"];

// round153_class_css_restore: class UI UX guardrails
const BESTIARI_CATEGORY_LABELS = {
  all: "Всё",
  monsters: "Монстры",
  gods: "Боги",
  lore: "Лор",
  mechanics: "Механики",
  spells: "Заклинания",
  items: "Предметы",
  feats: "Черты",
  classes: "Классы",
  subclasses: "Подклассы",
  races: "Расы",
  backgrounds: "Происхождения",
  factions: "Фракции",
  locations: "Локации",
  events: "События",
  conditions: "Состояния",
};

const BESTIARI_STORAGE_PREFIX = "dnd_trader_bestiari_";

const BESTIARI_MONSTER_SEED_URLS = [
  "/static/data/bestiary_bestiari_preview.json",
  "/static/data/bestiary_normalized_round1.json",
  "/static/bestiary_bestiari_preview.json",
  "/data/bestiary_bestiari_preview.json",
];

const BESTIARI_DEITY_SEED_URLS = [
  "/static/data/deities_normalized_round1_v2_clean.json",
  "/static/data/deities_rpg_fandom_round1_normalized_clean.json",
  "/static/deities_normalized_round1_v2_clean.json",
  "/data/deities_normalized_round1_v2_clean.json",
];

const BESTIARI_RACE_SEED_URLS = [
  "/static/data/races_bestiari_preview.json",
  "/static/data/races_normalized_round1.json",
  "/static/races_bestiari_preview.json",
  "/data/races_bestiari_preview.json",
];

const BESTIARI_BACKGROUND_SEED_URLS = [
  "/static/data/backgrounds_bestiari_preview.json",
  "/static/backgrounds_bestiari_preview.json",
  "/data/backgrounds_bestiari_preview.json",
];

const BESTIARI_CLASS_SEED_URLS = [
  "/static/data/classes_bestiari_preview.json",
  "/static/data/classes_normalized_round1.json",
  "/static/classes_bestiari_preview.json",
  "/data/classes_bestiari_preview.json",
];

const BESTIARI_FACTION_SEED_URLS = [
  "/static/data/factions_bestiari_preview.json",
  "/static/factions_bestiari_preview.json",
  "/data/factions_bestiari_preview.json",
];

const BESTIARI_CONDITION_SEED_URLS = [
  "/static/data/conditions_bestiari_preview.json",
  "/static/conditions_bestiari_preview.json",
  "/data/conditions_bestiari_preview.json",
];

const BESTIARI_MECHANIC_SEED_URLS = [
  "/static/data/mechanics_bestiari_preview.json",
  "/static/mechanics_bestiari_preview.json",
  "/data/mechanics_bestiari_preview.json",
];

const BESTIARI_LORE_SEED_URLS = [
  "/static/data/lore_bestiari_preview.json",
  "/static/lore_bestiari_preview.json",
  "/data/lore_bestiari_preview.json",
];

const BESTIARI_LOCATION_SEED_URLS = [
  "/static/data/locations_bestiari_preview.json",
  "/static/locations_bestiari_preview.json",
  "/data/locations_bestiari_preview.json",
];

const BESTIARI_SPELL_SEED_URLS = [
  "/static/data/spells_bestiari_preview.json",
  "/static/spells_bestiari_preview.json",
  "/data/spells_bestiari_preview.json",
];

const BESTIARI_FEAT_SEED_URLS = [
  "/static/data/feats_bestiari_preview.json",
  "/static/feats_bestiari_preview.json",
  "/data/feats_bestiari_preview.json",
];

const BESTIARI_ITEM_SEED_URLS = [
  "/static/data/phb_items_bestiari_preview.json",
  "/static/data/phb_items_normalized_round1.json",
  "/static/phb_items_bestiari_preview.json",
  "/data/phb_items_bestiari_preview.json",
];

const BESTIARI_MAGIC_ITEM_SEED_URLS = [
  "/static/data/dndsu_magic_items_bestiari_preview.json",
  "/static/data/dndsu_magic_items_normalized_round1.json",
  "/static/dndsu_magic_items_bestiari_preview.json",
  "/data/dndsu_magic_items_bestiari_preview.json",
];

const BESTIARI_DEFAULT_ENTRIES = [
  {
    id: "monster-goblin",
    category: "monsters",
    title: "Гоблин",
    subtitle: "Маленький гуманоид, нейтрально-злой",
    tags: ["монстр", "низкий CR", "засады"],
    source: "SRD / seed",
    summary:
      "Мелкий, подлый и опасный в группе противник, который полагается на численность, укрытия и грязные трюки.",
    body: [
      "Гоблины хороши как базовый враг ранней кампании, как дозорные, лазутчики, мародёры и часть более крупных враждебных фракций.",
      "Для ГМа это удобная сущность для настройки сложности: меняя экипировку, местность и поддержку, можно легко менять ощущение боя без полной замены монстра.",
    ],
    full_description: [
      "Гоблины редко действуют честно. Они ценят выживание выше славы и предпочитают удары из тени, ловушки, натравливание зверья и отступление туда, где их трудно преследовать.",
      "В лоре они полезны не только как 'мелкие враги', но и как индикатор того, насколько территория стала небезопасной: где появляются гоблины, там часто слабая власть, раздробленное пограничье или более страшная сила за спиной.",
    ],
    related: ["faction-tribes", "mechanic-advantage-disadvantage"],
    player_visible: true,
    gm_only: false,
    statblock: {
      level_like: "CR 1/4",
      size: "Маленький",
      type: "Гуманоид (гоблиноид)",
      alignment: "Нейтрально-злой",
      ac: "15 (кожаный доспех, щит)",
      hp: "7 (2к6)",
      speed: "30 фт",
      initiative: "+2",
      proficiency_bonus: "+2",
      abilities: {
        str: 8,
        dex: 14,
        con: 10,
        int: 10,
        wis: 8,
        cha: 8,
      },
      skills: ["Скрытность +6", "Атлетика +2"],
      senses: ["Тёмное зрение 60 фт", "Пассивное восприятие 9"],
      languages: ["Общий", "Гоблинский"],
      traits: [
        {
          name: "Проворный побег",
          text: "Гоблин может совершить Отход или Засаду бонусным действием в каждый свой ход.",
        },
      ],
      actions: [
        {
          name: "Ятаган",
          text: "Рукопашная атака оружием: +4 к попаданию, досягаемость 5 фт, одна цель. Попадание: 5 (1к6 + 2) рубящего урона.",
        },
        {
          name: "Короткий лук",
          text: "Дальнобойная атака оружием: +4 к попаданию, дистанция 80/320 фт, одна цель. Попадание: 5 (1к6 + 2) колющего урона.",
        },
      ],
    },
  },
  {
    id: "god-mystra",
    category: "gods",
    title: "Мистра",
    subtitle: "Божество магии во Forgotten Realms",
    tags: ["бог", "магия", "лорд лора"],
    source: "Forgotten Realms",
    summary:
      "Мистра связана с Плетением — самой тканью магии, через которую большинство смертных взаимодействуют с арканой.",
    body: [
      "Карточка божества в bestiari нужна не только для справки, но и как узел связей: храмы, культы, враги, запреты, артефакты и заклинания.",
    ],
    full_description: [
      "В магических кампаниях Мистра полезна как глобальная опорная точка мира. Через неё удобно объяснять нестабильность магии, ограничения арканы, катастрофы Плетения и культурное отношение к волшебству.",
      "Такую запись можно в будущем связывать с персонажами-магами, организациями, запретными школами магии и историческими событиями.",
    ],
    related: ["spell-fireball", "class-wizard"],
    player_visible: true,
    gm_only: false,
    info_panels: [
      { label: "Сфера влияния", value: "Магия, Плетение, аркана" },
      { label: "Мир", value: "Forgotten Realms" },
      { label: "Тип записи", value: "Божество" },
    ],
  },
  {
    id: "mechanic-advantage-disadvantage",
    category: "mechanics",
    title: "Преимущество и помеха",
    subtitle: "Базовая механика модификации броска d20",
    tags: ["механика", "ядро правил", "d20"],
    source: "PHB / SRD",
    summary:
      "Когда у существа есть преимущество, оно бросает d20 дважды и берёт лучший результат. При помехе — худший.",
    body: [
      "Эта карточка нужна отдельно от монстров и предметов, потому что игрок часто ищет именно правило, а не сущность мира.",
    ],
    full_description: [
      "Преимущество и помеха — одна из самых удобных для игрока систем модификации броска, потому что она не требует постоянного суммирования чисел. В bestiari это должна быть самостоятельная запись механики с короткой формулировкой, примерами и связанными сущностями.",
    ],
    related: ["monster-goblin"],
    player_visible: true,
    gm_only: false,
    mechanics: {
      short_rules: [
        "Преимущество: брось 2d20, возьми лучший.",
        "Помеха: брось 2d20, возьми худший.",
        "Несколько источников преимущества не складываются так же, как и несколько источников помехи.",
      ],
      examples: [
        "Невидимость может дать преимущество на атаку.",
        "Стрельба по цели в сильном укрытии может наложить помеху.",
      ],
    },
  },
  {
    id: "spell-fireball",
    category: "spells",
    title: "Огненный шар",
    subtitle: "3 круг, мощное заклинание области",
    tags: ["заклинание", "огонь", "урон"],
    source: "PHB",
    summary:
      "Классическое арканное заклинание, наносящее сильный урон по области и задающее тон боевой магии среднего уровня.",
    body: [
      "Это хороший пример карточки заклинания, где игроку нужна не только формула, но и понятное краткое объяснение назначения.",
    ],
    full_description: [
      "Заклинание создаёт взрыв огня в точке на дистанции и хорошо показывает философию арканного контроля пространства. В справочнике такую запись удобно связывать с классами, школой магии, типом урона, божествами магии и предметами, усиливающими огонь.",
    ],
    related: ["god-mystra", "class-wizard"],
    player_visible: true,
    gm_only: false,
    spell_data: {
      level: "3 круг",
      school: "Воплощение",
      casting_time: "1 действие",
      range: "150 фт",
      components: "В, С, М",
      duration: "Мгновенно",
      ritual: false,
      concentration: false,
      classes: ["Волшебник", "Чародей"],
      damage: "8к6 огнём",
      save: "Ловкость",
      higher_levels: "Урон увеличивается на 1к6 за каждый уровень ячейки выше 3.",
    },
  },
  {
    id: "item-bag-of-holding",
    category: "items",
    title: "Сумка хранения",
    subtitle: "Знаковый магический утилитарный предмет",
    tags: ["предмет", "магия", "инвентарь"],
    source: "DMG",
    summary:
      "Один из самых узнаваемых магических предметов, полезный и для игроков, и для экономики кампании.",
    body: [
      "Для D&D Trader эта запись особенно важна, потому что её можно напрямую связывать с логикой инвентаря, экипировки, торговцев и механиками хранения.",
    ],
    full_description: [
      "Такой предмет в bestiari — это уже не просто лорный текст, а карточка предмета со свойствами, условиями использования, возможными рисками и ссылками на смежные правила. Именно под это потом удобно подтягивать базу предметов из JSON и каноничных источников.",
    ],
    related: ["mechanic-advantage-disadvantage"],
    player_visible: true,
    gm_only: false,
    item_data: {
      rarity: "Необычный",
      type: "Чудесный предмет",
      slot: "Инвентарь / контейнер",
      attunement: "Не требуется",
      weight_lb: "15",
      value_gp: "—",
      properties: [
        "Вмещает существенно больше, чем выглядит снаружи",
        "Связана с темой переноски и логистики партии",
      ],
    },
  },
  {
    id: "class-wizard",
    category: "classes",
    title: "Волшебник",
    subtitle: "Арканный заклинатель, строящий силу на знаниях",
    tags: ["класс", "магия", "интеллект"],
    source: "PHB",
    summary:
      "Класс с широким доступом к заклинаниям, сильной связью с книгой заклинаний и высокой гибкостью подготовки.",
    body: [
      "В будущем такая запись должна уметь тянуть подклассы, прогрессию, базовые умения, рекомендуемые предметы и связанные механики.",
    ],
    related: ["spell-fireball", "god-mystra"],
    player_visible: true,
    gm_only: false,
    class_data: {
      hit_die: "к6",
      primary_ability: "Интеллект",
      proficiencies: ["Кинжалы", "Дротики", "Пращи", "Посохи", "Лёгкие арбалеты"],
      saves: ["Интеллект", "Мудрость"],
      core_features: ["Колдовство", "Восстановление заклинаний", "Книга заклинаний"],
    },
  },
  {
    id: "lore-spellplague",
    category: "lore",
    title: "Spellplague",
    subtitle: "Исторический катаклизм, связанный с магией",
    tags: ["лор", "история", "магия"],
    source: "Forgotten Realms",
    summary:
      "Пример большой лорной записи, где игроку нужен и короткий обзор, и возможность раскрыть длинный текст.",
    body: [
      "Катастрофы такого масштаба лучше хранить как отдельные сущности, а не как абзац внутри случайной статьи, потому что потом на них можно ссылаться из богов, локаций, классов и исторических записей.",
    ],
    full_description: [
      "Большие лорные записи должны поддерживать режим 'читать дальше', потому что игроку не всегда нужен весь текст сразу. Иногда он хочет только краткое объяснение, а иногда — полноценную историческую справку с последствиями, ключевыми участниками и влиянием на современный мир.",
      "Под такой формат bestiari удобно тянуть и самодельный лор кампании, и каноничный сеттинговый материал, не смешивая всё в одну бесконечную заметку.",
    ],
    related: ["god-mystra"],
    player_visible: true,
    gm_only: false,
  },
];

function getEl(id) {
  return document.getElementById(id);
}

function showToast(message) {
  if (typeof window.showToast === "function") {
    window.showToast(message);
    return;
  }
  console.log(message);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function safeText(value, fallback = "") {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeRole(role) {
  const raw = String(role || "").trim().toLowerCase();
  return raw === "gm" || raw === "admin" ? "gm" : "player";
}

function getCurrentRole() {
  return normalizeRole(
    window.__appUserRole ||
      window.__userRole ||
      window.__appUser?.role ||
      document.body?.dataset?.role ||
      "player"
  );
}

function getCurrentUser() {
  return window.__appUser || null;
}

function getStorageKey() {
  const user = getCurrentUser();
  const userKey = user?.email || user?.id || (localStorage.getItem("token") ? "auth-user" : "guest");
  return `${BESTIARI_STORAGE_PREFIX}${userKey}`;
}

function getHeaders(withJson = false) {
  const headers = {};
  const token = localStorage.getItem("token") || "";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (withJson) headers["Content-Type"] = "application/json";
  return headers;
}

async function apiGet(urls) {
  const list = Array.isArray(urls) ? urls : [urls];
  for (const url of list) {
    try {
      const res = await fetch(url, { headers: getHeaders() });
      if (!res.ok) continue;
      return await res.json();
    } catch (_) {}
  }
  return null;
}

function makeId(prefix = "entry") {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function normalizeTextBlock(value) {
  if (value === null || value === undefined || value === "") return [];

  if (Array.isArray(value)) {
    return value
      .flatMap((item) => normalizeTextBlock(item))
      .map((item) => String(item || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .filter((item) => !/^\[object Object\]$/i.test(item));
  }

  if (typeof value === "object") {
    const candidates = [];

    if (value.raw_text !== undefined) candidates.push(value.raw_text);
    if (value.mechanics_text !== undefined) candidates.push(value.mechanics_text);
    if (value.summary !== undefined) candidates.push(value.summary);
    if (value.text !== undefined) candidates.push(value.text);
    if (value.description !== undefined) candidates.push(value.description);
    if (value.body !== undefined) candidates.push(value.body);
    if (value.full_description !== undefined) candidates.push(value.full_description);
    if (value.paragraphs !== undefined) candidates.push(value.paragraphs);
    if (value.lines !== undefined) candidates.push(value.lines);
    if (value.short_rules !== undefined) candidates.push(value.short_rules);
    if (value.rules !== undefined) candidates.push(value.rules);

    if (value.section_buckets && typeof value.section_buckets === "object") {
      for (const bucket of Object.values(value.section_buckets)) {
        if (Array.isArray(bucket)) candidates.push(bucket);
        else if (bucket && typeof bucket === "object") {
          if (bucket.raw_lines !== undefined) candidates.push(bucket.raw_lines);
          if (bucket.lines !== undefined) candidates.push(bucket.lines);
          if (bucket.text !== undefined) candidates.push(bucket.text);
        }
      }
    }

    return candidates
      .flatMap((item) => normalizeTextBlock(item))
      .map((item) => String(item || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .filter((item) => !/^\[object Object\]$/i.test(item));
  }

  return String(value || "")
    .split(/\n{2,}|\r?\n/)
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .filter((item) => !/^\[object Object\]$/i.test(item));
}

function parseKeyValueLines(value) {
  const lines = normalizeTextBlock(value);
  const map = {};
  for (const line of lines) {
    const [key, ...rest] = line.split(":");
    if (!key || !rest.length) continue;
    map[key.trim().toLowerCase()] = rest.join(":").trim();
  }
  return map;
}

function normalizeAbilityScoreValue(value, fallback = 10) {
  if (value && typeof value === "object") {
    const score = value.score ?? value.value ?? value.base ?? value.raw;
    const num = Number(String(score).match(/\d{1,2}/)?.[0] ?? score);
    return Number.isFinite(num) ? num : fallback;
  }
  const num = Number(String(value ?? "").match(/\d{1,2}/)?.[0] ?? value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeAbilities(raw = {}) {
  const source = raw || {};
  const fromLines = typeof raw === "string" ? parseKeyValueLines(raw) : {};
  const getValue = (keys, fallback = 10) => {
    for (const key of keys) {
      const direct = source[key];
      if (direct !== undefined && direct !== null && direct !== "") {
        return normalizeAbilityScoreValue(direct, fallback);
      }
      const lineVal = fromLines[key];
      if (lineVal !== undefined) {
        return normalizeAbilityScoreValue(lineVal, fallback);
      }
    }
    return fallback;
  };
  return {
    str: getValue(["str", "strength", "сила", "сил"]),
    dex: getValue(["dex", "dexterity", "ловкость", "лов"]),
    con: getValue(["con", "constitution", "телосложение", "тел"]),
    int: getValue(["int", "intelligence", "интеллект", "инт"]),
    wis: getValue(["wis", "wisdom", "мудрость", "мдр"]),
    cha: getValue(["cha", "charisma", "харизма", "хар"]),
  };
}

function normalizeMonsterNamedEntries(value, fallbackName = "Элемент") {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === "string") return item;
      const name = safeText(item?.name || item?.title || fallbackName);
      const text = safeText(item?.text || item?.body || item?.description || item?.raw_text || "");
      return {
        ...item,
        name,
        text,
      };
    }).filter((item) => typeof item === "string" ? item.trim() : (item.name || item.text));
  }
  return normalizeTextBlock(value).map((text) => ({ name: fallbackName, text }));
}


function normalizeMonsterXpText(value) {
  const raw = safeText(value);
  if (!raw) return "";
  const digits = raw.replace(/[\s\u00a0\u202f]+/g, "").match(/\d+/)?.[0] || "";
  if (!digits) return raw;
  const formatted = digits.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return /опыт/i.test(raw) ? `${formatted} опыта` : `${formatted} опыта`;
}

function extractMonsterXpFromText(value) {
  const text = Array.isArray(value)
    ? value.join("\n")
    : value && typeof value === "object"
      ? Object.values(value).map((item) => Array.isArray(item) ? item.join(" ") : String(item || "")).join("\n")
      : String(value || "");
  if (!text.trim()) return "";

  const patterns = [
    /Опасность\s*[:\s]*(?:CR\s*)?\d+(?:\/\d+)?[^\n(]*\(([\d\s\u00a0\u202f]+)\s*опыта\)/i,
    /(?:CR\s*)?\d+(?:\/\d+)?\s*\(([\d\s\u00a0\u202f]+)\s*опыта\)/i,
    /([\d\s\u00a0\u202f]{4,})\s*опыта/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return normalizeMonsterXpText(match[1]);
  }
  return "";
}

function getMonsterXpTextFromSources(raw = {}, challenge = {}) {
  const directCandidates = [
    challenge?.xp,
    challenge?.experience,
    raw?.xp,
    raw?.experience,
    raw?.challenge_xp,
    raw?.statblock?.xp,
    raw?.statblock?.experience,
    raw?.statblock?.challenge?.xp,
    raw?.statblock?.challenge?.experience,
  ];

  for (const candidate of directCandidates) {
    const normalized = normalizeMonsterXpText(candidate);
    if (normalized) return normalized;
  }

  const candidates = [
    challenge?.raw,
    challenge?.text,
    raw?.challenge,
    raw?.challenge_text,
    raw?.danger,
    raw?.cr_text,
    raw?.statblock?.challenge,
    raw?.statblock?.challenge_raw,
    raw?.raw?.challenge,
    raw?.raw?.danger,
    raw?.raw_text,
  ];

  if (Array.isArray(raw?.info_panels)) {
    for (const panel of raw.info_panels) {
      candidates.push(`${panel?.label || ""} ${panel?.value || ""}`);
    }
  }

  for (const key of ["page_lines", "raw_lines", "lines", "statblock_lines"]) {
    if (Array.isArray(raw?.[key])) candidates.push(raw[key].slice(0, 80).join("\n"));
    if (Array.isArray(raw?.raw?.[key])) candidates.push(raw.raw[key].slice(0, 80).join("\n"));
    if (Array.isArray(raw?.raw_preserved?.[key])) candidates.push(raw.raw_preserved[key].slice(0, 80).join("\n"));
  }

  for (const candidate of candidates) {
    const extracted = extractMonsterXpFromText(candidate);
    if (extracted) return extracted;
  }

  return "";
}

const MONSTER_SUPPLEMENTAL_SECTION_RE = /^(?:персонализация дракона|опционально\s*:|описание\b|источник\s*:|драконы и врожд[её]нное колдовство)\b/i;

function isMonsterSupplementalBreakEntry(entry = {}) {
  const name = typeof entry === "string" ? entry : safeText(entry?.name || entry?.title || "");
  const text = typeof entry === "string" ? entry : safeText(entry?.text || entry?.body || entry?.description || "");
  const head = [name, text].filter(Boolean).join("\n").trim();
  return MONSTER_SUPPLEMENTAL_SECTION_RE.test(head);
}

function splitMonsterEntriesAtSupplementalBreak(entries = []) {
  const main = [];
  const supplemental = [];
  let inSupplemental = false;

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!inSupplemental && isMonsterSupplementalBreakEntry(entry)) {
      inSupplemental = true;
    }
    if (inSupplemental) supplemental.push(entry);
    else main.push(entry);
  }

  return { main, supplemental };
}

function monsterTextList(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const raw = normalizeTextBlock(value.raw);
    if (raw.length) return raw;
    const items = normalizeTextBlock(value.items);
    if (items.length) return items;
  }
  return normalizeTextBlock(value);
}

function normalizeStatblock(raw = null) {
  if (!raw || typeof raw !== "object") return null;

  const sta = raw.size_type_alignment && typeof raw.size_type_alignment === "object"
    ? raw.size_type_alignment
    : {};
  const challenge = raw.challenge && typeof raw.challenge === "object"
    ? raw.challenge
    : {};

  const meaningfulKeys = [
    "level_like", "cr", "challenge_rating", "challenge", "size", "type", "alignment", "size_type_alignment",
    "ac", "armor_class", "hp", "hit_points", "speed", "initiative", "proficiency_bonus", "pb",
    "abilities", "stats", "saves", "saving_throws", "skills", "senses", "languages",
    "vulnerabilities", "damage_vulnerabilities", "resistances", "damage_resistances", "immunities", "damage_immunities", "conditions_immunity", "condition_immunities",
    "traits", "actions", "bonus_actions", "reactions", "legendary_actions", "mythic_actions", "lair_actions", "lair_effects", "regional_effects",
  ];
  const hasMeaningfulData = meaningfulKeys.some((key) => {
    const value = raw[key];
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object") return Object.keys(value).length > 0;
    return String(value ?? "").trim().length > 0;
  });
  if (!hasMeaningfulData) return null;

  const challengeValue = safeText(challenge.value || raw.cr || raw.challenge_rating || raw.level_like);
  const xp = getMonsterXpTextFromSources(raw, challenge);
  const abilities = raw.abilities || raw.stats ? normalizeAbilities(raw.abilities || raw.stats || {}) : null;

  return {
    level_like: safeText(raw.level_like || (challengeValue ? `CR ${challengeValue}` : raw.cr || raw.challenge_rating)),
    cr: challengeValue,
    xp,
    size: safeText(raw.size || sta.size),
    type: safeText(raw.type || sta.type),
    alignment: safeText(raw.alignment || sta.alignment),
    size_type_raw: safeText(sta.raw),
    ac: safeText(raw.ac || raw.armor_class),
    hp: safeText(raw.hp || raw.hit_points),
    speed: safeText(raw.speed),
    initiative: safeText(raw.initiative),
    proficiency_bonus: safeText(raw.proficiency_bonus || raw.pb),
    abilities,
    saves: monsterTextList(raw.saves || raw.saving_throws),
    skills: monsterTextList(raw.skills),
    senses: monsterTextList(raw.senses),
    languages: monsterTextList(raw.languages),
    vulnerabilities: monsterTextList(raw.vulnerabilities || raw.damage_vulnerabilities),
    resistances: monsterTextList(raw.resistances || raw.damage_resistances),
    immunities: monsterTextList(raw.immunities || raw.damage_immunities),
    conditions_immunity: monsterTextList(raw.conditions_immunity || raw.condition_immunities),
    traits: normalizeMonsterNamedEntries(raw.traits, "Особенность"),
    actions: normalizeMonsterNamedEntries(raw.actions, "Действие"),
    bonus_actions: normalizeMonsterNamedEntries(raw.bonus_actions, "Бонусное действие"),
    reactions: normalizeMonsterNamedEntries(raw.reactions, "Реакция"),
    legendary_actions: normalizeMonsterNamedEntries(raw.legendary_actions, "Легендарное действие"),
    mythic_actions: normalizeMonsterNamedEntries(raw.mythic_actions, "Мифическое действие"),
    lair_actions: normalizeMonsterNamedEntries(raw.lair_actions, "Действие логова"),
    lair_effects: normalizeMonsterNamedEntries(raw.lair_effects, "Эффект логова"),
    regional_effects: normalizeMonsterNamedEntries(raw.regional_effects, "Региональный эффект"),
  };
}

// Адаптация записей справочника с разной схемой. Не теряем исходный смысл при подготовке карточки.
function normalizeEntry(raw = {}) {
  const category = Object.prototype.hasOwnProperty.call(BESTIARI_CATEGORY_LABELS, raw.category)
    ? raw.category
    : "lore";

  return {
    id: safeText(raw.id, makeId(category)),
    category,
    title: safeText(raw.title, "Без названия"),
    subtitle: raw.background_data && raw.subtitle === "Предыстория / background D&D 5e" ? "Предыстория D&D 5e" : safeText(raw.subtitle),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String).filter(Boolean) : splitCsv(raw.tags),
    source: safeText(raw.source),
    source_url: safeText(raw.source_url || raw.sourceUrl || raw.url),
    summary: safeText(raw.summary),
    body: normalizeTextBlock(raw.body),
    full_description: normalizeTextBlock(raw.full_description || raw.fullBody || raw.long_text),
    related: Array.isArray(raw.related) ? raw.related.map(String).filter(Boolean) : splitCsv(raw.related),
    player_visible: raw.player_visible !== false,
    gm_only: raw.gm_only === true,
    info_panels: Array.isArray(raw.info_panels) ? raw.info_panels : [],
    statblock: normalizeStatblock(raw.statblock),
    lore_data: raw.lore_data || null,
    location_data: raw.location_data || null,
    faction_data: raw.faction_data || null,
    condition_data: raw.condition_data || null,
    mechanic_data: raw.mechanic_data || null,
    feat_data: raw.feat_data && typeof raw.feat_data === "object" ? raw.feat_data : null,
    spell_data: raw.spell_data && typeof raw.spell_data === "object" ? raw.spell_data : null,
    item_data: raw.item_data && typeof raw.item_data === "object" ? raw.item_data : null,
    class_data: raw.class_data && typeof raw.class_data === "object" ? raw.class_data : null,
    mechanics: raw.mechanics && typeof raw.mechanics === "object" ? raw.mechanics : null,
    monster_data: raw.monster_data && typeof raw.monster_data === "object" ? raw.monster_data : null,
    deity_data: raw.deity_data && typeof raw.deity_data === "object" ? raw.deity_data : null,
    race_data: raw.race_data && typeof raw.race_data === "object" ? raw.race_data : null,
    background_data: raw.background_data && typeof raw.background_data === "object" ? raw.background_data : null,
    review_status: safeText(raw.review_status || raw.reviewStatus),
    review: raw.review && typeof raw.review === "object" ? raw.review : null,
    quality: raw.quality && typeof raw.quality === "object" ? raw.quality : null,
    section_buckets: raw.section_buckets && typeof raw.section_buckets === "object" ? raw.section_buckets : null,
    site_noise_lines: Array.isArray(raw.site_noise_lines) ? raw.site_noise_lines.map(String).filter(Boolean) : [],
    classification_flags: Array.isArray(raw.classification_flags) ? raw.classification_flags.map(String).filter(Boolean) : [],
    raw_fields: raw.raw_fields && typeof raw.raw_fields === "object" ? raw.raw_fields : null,
  };
}

function compactList(value, limit = 0) {
  const arr = Array.isArray(value)
    ? value.map((item) => String(item || "").trim()).filter(Boolean)
    : splitCsv(value);
  const safe = limit > 0 ? arr.slice(0, limit) : arr;
  return safe.join(", ");
}

function normalizeSourceToString(source) {
  if (!source) return "";
  if (typeof source === "string") return source;
  if (typeof source === "object") {
    return [source.site, source.page_title, source.url].filter(Boolean).join(" / ");
  }
  return String(source);
}

function cleanDraftSummary(value, fallback = "") {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text || text.includes("Черновая карточка божества")) return fallback;
  return text;
}

function splitLoreParagraphs(value, fallback = "") {
  const text = cleanDraftSummary(value, fallback);
  if (!text) return [];

  const sentences = text.split(/(?<=[.!?…])\s+/).map((item) => item.trim()).filter(Boolean);
  const chunks = [];
  let current = "";

  for (const sentence of sentences) {
    if ((current + " " + sentence).trim().length <= 520) {
      current = (current + " " + sentence).trim();
    } else {
      if (current) chunks.push(current);
      current = sentence;
    }
  }

  if (current) chunks.push(current);
  return chunks.length ? chunks.slice(0, 4) : [text];
}

function shortenForSummary(value, maxLength = 260) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

const BESTIARI_VALUE_LABELS = {
  lawful_good: "законно-добрый",
  neutral_good: "нейтрально-добрый",
  chaotic_good: "хаотично-добрый",
  lawful_neutral: "законно-нейтральный",
  neutral: "нейтральный",
  chaotic_neutral: "хаотично-нейтральный",
  lawful_evil: "законно-злой",
  neutral_evil: "нейтрально-злой",
  chaotic_evil: "хаотично-злой",
  needs_rewrite: "требует вычитки",
  forgotten_realms: "Забытые Королевства",
  deity_fields: "поля божества",
  domains_are_legacy_or_mixed: "домены источника не 5e",
  domains_need_manual_5e_mapping: "домены требуют ручной сверки",
  alignment_matrix_detected: "мировоззрение требует сверки",
  needs_manual_alignment: "мировоззрение требует ручной сверки",
  missing_or_weak_intro_summary: "описание требует выжимки",
  knowledge: "Знание",
  arcana: "Аркана",
  life: "Жизнь",
  light: "Свет",
  nature: "Природа",
  tempest: "Буря",
  trickery: "Обман",
  war: "Война",
  death: "Смерть",
  forge: "Кузня",
  grave: "Могила",
  order: "Порядок",
  peace: "Мир",
  twilight: "Сумерки",
};

function localizeCodexValue(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return BESTIARI_VALUE_LABELS[raw] || raw.replaceAll("_", " ");
}

function localizeDomainList(value) {
  const arr = Array.isArray(value) ? value : splitCsv(value);
  return arr.map((item) => localizeCodexValue(item)).filter(Boolean).join(", ");
}

function uniqueCompactValues(values = [], limit = 8) {
  const out = [];
  for (const value of values) {
    const clean = String(value || "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (!out.some((item) => item.toLowerCase() === clean.toLowerCase())) out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function getDeityPublicTags(entry, limit = 6) {
  const data = entry?.deity_data || {};
  const values = [
    ...(Array.isArray(data.portfolio) ? data.portfolio : []),
    ...(Array.isArray(data.domains_5e_candidate) ? data.domains_5e_candidate.map(localizeCodexValue) : []),
    data.alignment_clean ? localizeCodexValue(data.alignment_clean) : "",
  ].filter(Boolean);
  return uniqueCompactValues(values, limit);
}

function getDeitySourceLink(entry) {
  const raw = String(entry?.source_url || "").trim();
  if (raw && /^https?:\/\//i.test(raw)) return raw;
  if (entry?.source && /^https?:\/\//i.test(String(entry.source))) return String(entry.source).trim();
  return "";
}


function normalizeDeityFullLore(raw = {}) {
  const lore = raw.full_lore && typeof raw.full_lore === "object" ? raw.full_lore : null;
  const cleanLoreLine = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const cleanLoreParagraphs = (value) => {
    if (Array.isArray(value)) {
      return value.map(cleanLoreLine).filter((text) => text.length > 24);
    }
    return String(value || "")
      .split(/\n{2,}|\r?\n/)
      .map(cleanLoreLine)
      .filter((text) => text.length > 24);
  };

  const sectionsRaw = Array.isArray(raw.lore_sections)
    ? raw.lore_sections
    : Array.isArray(lore?.sections)
      ? lore.sections
      : [];

  const sections = sectionsRaw
    .map((section) => {
      const title = cleanLoreLine(section?.title || section?.heading || section?.name || "Раздел");
      const paragraphs = cleanLoreParagraphs(section?.paragraphs || section?.items || section?.lines);
      const text = paragraphs.length
        ? paragraphs.join("\n\n")
        : cleanLoreLine(section?.text || section?.body || section?.content || "");
      return {
        title,
        text,
        paragraphs: paragraphs.length ? paragraphs : cleanLoreParagraphs(text),
      };
    })
    .filter((section) => section.title && (section.text.length > 24 || section.paragraphs.length));

  const paragraphsRaw = Array.isArray(raw.full_description_paragraphs)
    ? raw.full_description_paragraphs
    : Array.isArray(lore?.paragraphs)
      ? lore.paragraphs
      : [];

  const paragraphs = cleanLoreParagraphs(paragraphsRaw);

  return {
    available: Boolean(raw.full_lore_available || lore?.available || sections.length || paragraphs.length),
    sections,
    paragraphs,
    dogma: cleanLoreLine(raw.dogma_draft || lore?.dogma || ""),
    church: cleanLoreLine(raw.church_draft || lore?.church || ""),
    rituals: cleanLoreLine(raw.rituals_draft || lore?.rituals || ""),
    history: cleanLoreLine(raw.history_draft || lore?.history || ""),
  };
}
function dedupeLoreParagraphs(paragraphs = []) {
  const seen = new Set();
  const out = [];

  for (const paragraph of paragraphs) {
    const clean = String(paragraph || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 24) continue;
    const key = clean.toLowerCase().slice(0, 180);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }

  return out;
}

function buildDeityInfoPanels(raw = {}) {
  const panels = [];
  const push = (label, value) => {
    const safe = String(value || "").replace(/\s+/g, " ").trim();
    if (safe) panels.push({ label, value: safe });
  };

  push("Тип", "Божество");
  push("Мировоззрение", localizeCodexValue(raw.alignment_clean || raw.alignment_raw));
  push("Сферы", compactList(raw.portfolio));
  push("Домены 5e", localizeDomainList(raw.domains_5e_candidate));
  push("План", raw.home_plane);
  push("Символ", raw.symbol);
  push("Прихожане", compactList(raw.worshippers));
  push("Союзники", compactList(raw.allies));
  push("Враги", compactList(raw.enemies));

  return panels;
}

function convertDeityToBestiariEntry(raw = {}) {
  const slug = safeText(raw.slug || raw.en_name || raw.ru_name, makeId("god"));
  const title = safeText(raw.ru_name || raw.title, "Безымянное божество");
  const titles = compactList(raw.titles, 3);
  const portfolio = compactList(raw.portfolio, 5);
  const subtitle = titles || portfolio || raw.en_name || "Божество";
  const fallback = portfolio
    ? `Божество Forgotten Realms. Сферы влияния: ${portfolio}.`
    : "Божество Forgotten Realms. Карточка создана из чернового lore-слоя и требует ручной выжимки.";
  const paragraphs = splitLoreParagraphs(raw.player_summary_draft, fallback);
  const fullLore = normalizeDeityFullLore(raw);
  const fullLoreParagraphs = dedupeLoreParagraphs([
    ...fullLore.paragraphs,
    ...fullLore.sections.flatMap((section) => {
      const sectionParagraphs = Array.isArray(section.paragraphs) && section.paragraphs.length
        ? section.paragraphs
        : section.text
          ? [section.text]
          : [];
      return sectionParagraphs.map((paragraph, index) => index === 0 ? `${section.title}: ${paragraph}` : paragraph);
    }),
  ]);
  const source = normalizeSourceToString(raw.source) || "RPG Fandom RU / Forgotten Realms";
  const sourceUrl = raw.source?.url || raw.source_url || "";
  const related = [
    ...(Array.isArray(raw.allies) ? raw.allies : []),
    ...(Array.isArray(raw.enemies) ? raw.enemies : []),
  ].map(String).filter(Boolean);

  return {
    id: `god-${slug}`,
    category: "gods",
    title,
    subtitle,
    tags: Array.isArray(raw.tags) ? raw.tags : ["бог", "божество", "forgotten_realms", "5e14"],
    source,
    source_url: sourceUrl,
    summary: shortenForSummary(paragraphs[0] || fallback),
    body: paragraphs.length ? [paragraphs[0]] : [fallback],
    full_description: fullLoreParagraphs.length ? fullLoreParagraphs : paragraphs.slice(1),
    related: [...new Set(related)].slice(0, 12),
    player_visible: raw.visibility?.player_summary !== false,
    gm_only: false,
    info_panels: buildDeityInfoPanels(raw),
    statblock: null,
    deity_data: {
      ru_name: title,
      pantheon: raw.pantheon || "",
      en_name: raw.en_name || "",
      titles: Array.isArray(raw.titles) ? raw.titles : [],
      portfolio: Array.isArray(raw.portfolio) ? raw.portfolio : [],
      alignment_clean: raw.alignment_clean || "",
      alignment_raw: raw.alignment_raw || "",
      domains_5e_candidate: Array.isArray(raw.domains_5e_candidate) ? raw.domains_5e_candidate : [],
      domains_legacy_raw: Array.isArray(raw.domains_legacy_raw || raw.domains) ? (raw.domains_legacy_raw || raw.domains) : [],
      domains_unresolved: Array.isArray(raw.domains_unresolved) ? raw.domains_unresolved : [],
      worshippers: Array.isArray(raw.worshippers) ? raw.worshippers : [],
      allies: Array.isArray(raw.allies) ? raw.allies : [],
      enemies: Array.isArray(raw.enemies) ? raw.enemies : [],
      home_plane: raw.home_plane || "",
      symbol: raw.symbol || "",
      setting: raw.setting || "",
      classification_flags: Array.isArray(raw.classification_flags) ? raw.classification_flags : [],
      rewrite_needed: raw.rewrite_needed !== false,
      review_status: raw.review_status || "needs_rewrite",
      full_lore: fullLore,
    },
    review_status: raw.review_status || "needs_rewrite",
    classification_flags: Array.isArray(raw.classification_flags) ? raw.classification_flags : [],
    raw_fields: raw.raw_fields && typeof raw.raw_fields === "object" ? raw.raw_fields : null,
  };
}

function isDeitySeedItem(item = {}) {
  return item?.type === "deity" ||
    item?.entity_type === "deity" ||
    item?.category === "gods" ||
    Array.isArray(item?.portfolio) ||
    Array.isArray(item?.domains_5e_candidate) ||
    Array.isArray(item?.worshippers) ||
    Boolean(item?.alignment_clean || item?.alignment_raw || item?.home_plane || item?.symbol);
}

function isRaceSeedItem(item = {}) {
  const section = String(item?.category_section || "").toLowerCase();
  const id = String(item?.id || "").toLowerCase();
  return item?.type === "race" ||
    item?.entity_type === "race" ||
    item?.category === "races" ||
    id.startsWith("race-") ||
    section.includes("расы") ||
    section.includes("происхождения");
}

function cleanRaceTextList(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];

  for (const value of values) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }

  return out;
}

function filterRaceSpellRefs(refs = []) {
  const seen = new Set();
  const out = [];

  for (const ref of Array.isArray(refs) ? refs : []) {
    const path = String(ref?.path || "").trim();
    const title = String(ref?.title || "").replace(/\s+/g, " ").trim();
    if (!path || path === "/spells/" || !title || title.toLowerCase() === "заклинания") continue;
    const key = `${path}|${title}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, url: String(ref?.url || ""), path });
  }

  return out;
}

function raceSectionToLine(section = {}, limitParagraphs = 4) {
  const title = String(section?.title || "").replace(/\s+/g, " ").trim();
  const paragraphs = cleanRaceTextList(section?.paragraphs || [])
    .filter((paragraph) => !paragraph.startsWith("Источник:"))
    .slice(0, limitParagraphs);

  if (!title || !paragraphs.length) return "";
  return `${title}: ${paragraphs.join(" ")}`;
}

function buildRaceInfoPanels(raw = {}, isOrigin = false) {
  const quality = raw.quality || {};
  const panels = [];
  const push = (label, value) => {
    const safe = String(value || "").replace(/\s+/g, " ").trim();
    if (safe) panels.push({ label, value: safe });
  };

  push("EN", raw.en_name);
  push("Источник", normalizeSourceToString(raw.source) || compactList(raw.source_tags));
  push("Тип", isOrigin ? "Происхождение" : "Раса");
  push("Секций", quality.section_count);
  push("Особенностей", quality.trait_count);

  return panels;
}

function normalizeRaceSourceRefs(refs = []) {
  const seen = new Set();
  const out = [];

  for (const ref of Array.isArray(refs) ? refs : []) {
    const title = String(ref?.title || ref?.name || ref?.ru_name || "").replace(/\s+/g, " ").trim();
    const url = String(ref?.url || ref?.source_url || "").trim();
    const path = String(ref?.path || ref?.source_path || "").trim();
    if (!title && !url && !path) continue;
    if (/^заклинания$/i.test(title) || path === "/spells/") continue;
    const key = `${title}|${url}|${path}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...ref, title, url, path });
  }

  return out;
}

function getRaceRoundData(raw = {}) {
  return raw.race_data && typeof raw.race_data === "object" ? raw.race_data : {};
}

function getRaceTraits(raw = {}) {
  const data = getRaceRoundData(raw);
  return getClassArray(
    data.traits_round2 ||
    data.traits_round1 ||
    raw.traits_round2 ||
    raw.traits_round1 ||
    raw.traits ||
    []
  );
}

function getRaceVariants(raw = {}) {
  const data = getRaceRoundData(raw);
  return getClassArray(
    data.variants_round2 ||
    data.variant_refs_round2 ||
    raw.variants_round2 ||
    raw.variant_refs_round2 ||
    raw.variants ||
    []
  );
}

function getRaceTables(raw = {}) {
  const data = getRaceRoundData(raw);
  return getClassArray(data.tables_round2 || raw.tables_round2 || raw.tables || []);
}

function getRaceSpellRefs(raw = {}) {
  const data = getRaceRoundData(raw);
  return normalizeRaceSourceRefs(
    data.spell_refs_round2 ||
    data.spell_refs_round1 ||
    raw.spell_refs_round2 ||
    raw.spell_refs_round1 ||
    raw.spell_refs ||
    []
  );
}

function normalizeRaceTrait(trait = {}, fallbackIndex = 0) {
  if (typeof trait === "string") {
    return {
      name: `Особенность ${fallbackIndex + 1}`,
      kind: "feature",
      text: trait.replace(/\s+/g, " ").trim(),
    };
  }

  const name = getClassText(trait.name || trait.title || trait.label || trait.trait_name, `Особенность ${fallbackIndex + 1}`);
  const kind = getClassText(trait.kind || trait.type || trait.group || "feature", "feature");
  const text = getClassText(trait.text || trait.description || trait.summary || trait.content || trait.body || trait.rules, "");

  return { ...trait, name, kind, text };
}

function normalizeRaceVariant(variant = {}, fallbackIndex = 0) {
  if (typeof variant === "string") {
    return {
      title: variant.replace(/\s+/g, " ").trim() || `Вариант ${fallbackIndex + 1}`,
      relationship_guess: "variant",
      group_title: "Варианты",
      text: "",
    };
  }

  return {
    ...variant,
    title: getClassText(variant.title || variant.name || variant.ru_name || variant.label, `Вариант ${fallbackIndex + 1}`),
    relationship_guess: getClassText(variant.relationship_guess || variant.relationship || variant.kind || "variant", "variant"),
    group_title: getClassText(variant.group_title || variant.group || variant.source_section || variant.section_title || "", ""),
    text: getClassText(variant.text || variant.description || variant.summary || variant.body || "", ""),
    url: getClassText(variant.url || variant.source_url || "", ""),
  };
}

function getRaceKindLabel(kind = "") {
  const key = String(kind || "").toLowerCase();
  const labels = {
    ability_score_increase: "характеристики",
    age: "возраст",
    alignment: "мировоззрение",
    size: "размер",
    speed: "скорость",
    darkvision: "зрение",
    languages: "языки",
    proficiency: "владение",
    resistance: "сопротивление",
    spellcasting_or_magic: "магия",
    choice: "выбор",
    feature: "особенность",
  };
  return labels[key] || kind || "особенность";
}

function convertRaceToBestiariEntry(raw = {}) {
  const roundData = getRaceRoundData(raw);
  const slug = safeText(raw.slug || roundData.slug || roundData.race_id || raw.en_name || roundData.en_name || raw.ru_name || raw.title, makeId("race"));
  const title = safeText(raw.ru_name || roundData.ru_name || raw.title_ru || raw.title || raw.title_raw, "Безымянная раса");
  const enName = safeText(raw.en_name || roundData.en_name || raw.title_en);
  const sourceTags = Array.isArray(raw.source_tags)
    ? raw.source_tags.map(String).filter(Boolean)
    : Array.isArray(roundData.source_tags)
      ? roundData.source_tags.map(String).filter(Boolean)
      : [];
  const sectionName = safeText(raw.category_section || raw.section);
  const isOrigin = Boolean(roundData.is_origin) || sectionName === "Происхождения" || /origin|lineage/i.test(String(raw.type || raw.subtitle || ""));
  const sections = Array.isArray(raw.sections) ? raw.sections : [];
  const traits = getRaceTraits(raw);
  const variants = getRaceVariants(raw);
  const tables = getRaceTables(raw);
  const spellRefs = getRaceSpellRefs(raw);
  const source = normalizeSourceToString(raw.source) || normalizeSourceToString(roundData.source) || "DnD.su";
  const sourceUrl = raw.source_url || raw.url || roundData.source_url || "";

  let intro = normalizeTextBlock(raw.body || raw.intro_paragraphs || []);
  if (!intro.length) {
    for (const section of sections) {
      const titleLower = String(section?.title || "").toLowerCase();
      const paragraphs = cleanRaceTextList(section?.paragraphs || [])
        .filter((paragraph) => !paragraph.startsWith("Источник:"));
      if (paragraphs.length && (titleLower.includes(String(raw.ru_name || raw.title || "").toLowerCase()) || !intro.length)) {
        intro = paragraphs.slice(0, 3);
        if (titleLower.includes(String(raw.ru_name || raw.title || "").toLowerCase())) break;
      }
    }
  }

  const summary = shortenForSummary(raw.summary || intro[0] || "");
  const fullDescription = normalizeTextBlock(raw.full_description).length
    ? normalizeTextBlock(raw.full_description)
    : sections
      .map((section) => raceSectionToLine(section, 4))
      .filter(Boolean)
      .filter((line) => !line.startsWith("Комментарии:") && !line.startsWith("Галерея:"))
      .slice(0, 40);

  const featureLines = [];
  const seenFeatureLines = new Set();
  for (const trait of traits) {
    const normalized = normalizeRaceTrait(trait, featureLines.length);
    if (!normalized.name || !normalized.text) continue;
    const line = `${normalized.name}. ${normalized.text}`;
    const key = line.toLowerCase().slice(0, 180);
    if (seenFeatureLines.has(key)) continue;
    seenFeatureLines.add(key);
    featureLines.push(line);
  }

  return {
    id: raw.id || `race-${slug}`,
    category: "races",
    title,
    subtitle: raw.subtitle || (isOrigin ? "Происхождение" : "Раса / происхождение D&D 5e"),
    tags: [isOrigin ? "происхождение" : "раса", "dnd.su", ...sourceTags, ...(roundData.is_variant ? ["вариант"] : [])].filter(Boolean),
    source,
    source_url: sourceUrl,
    summary,
    body: intro.slice(0, 3),
    full_description: fullDescription.length ? fullDescription : intro.slice(1),
    related: [
      ...variants.map((ref) => ref.title || ref.name || "").filter(Boolean),
      ...spellRefs.map((ref) => ref.title || "").filter(Boolean),
    ].slice(0, 32),
    player_visible: raw.player_visible !== false && raw.visibility?.player_summary !== false,
    gm_only: raw.gm_only === true,
    info_panels: Array.isArray(raw.info_panels) && raw.info_panels.length ? raw.info_panels : buildRaceInfoPanels({ ...raw, quality: raw.quality || roundData.quality || {} }, isOrigin),
    mechanics: {
      short_rules: featureLines.slice(0, 24),
      examples: [],
    },
    race_data: {
      ...roundData,
      race_id: roundData.race_id || raw.race_id || raw.id || `race-${slug}`,
      ru_name: title,
      en_name: enName,
      source_tags: sourceTags,
      source_path: roundData.source_path || raw.source_path || raw.path || "",
      is_origin: isOrigin,
      is_variant: Boolean(roundData.is_variant),
      variant_of: roundData.variant_of || raw.variant_of || "",
      family_id: roundData.family_id || raw.family_id || "",
      quality: raw.quality || roundData.quality || {},
      traits_round1: traits,
      traits_round2: traits,
      variants_round2: variants,
      variant_refs_round2: variants,
      tables_round2: tables,
      spell_refs_round1: spellRefs,
      spell_refs_round2: spellRefs,
      traits_by_kind: roundData.traits_by_kind || {},
      lss_ready: roundData.lss_ready || {},
    },
    review_status: raw.review_status || "needs_cleaning",
    quality: raw.quality || roundData.quality || null,
    raw_fields: raw.raw_fields && typeof raw.raw_fields === "object" ? raw.raw_fields : null,
  };
}

function isClassSeedItem(item = {}) {
  return item?.entity_type === "class" || item?.type === "class" || Boolean(item?.class_data);
}

function classSectionToLine(section = {}, limit = 4) {
  const title = String(section?.title || "").replace(/\s+/g, " ").trim();
  const paragraphs = Array.isArray(section?.paragraphs)
    ? section.paragraphs.map((item) => String(item || "").replace(/\s+/g, " ").trim()).filter(Boolean)
    : [];
  if (!title || !paragraphs.length) return "";
  return `${title}: ${paragraphs.slice(0, limit).join(" ")}`;
}

function normalizeClassFeatureLine(feature = {}) {
  const name = String(feature?.name || "").replace(/\s+/g, " ").trim();
  const text = String(feature?.text || "").replace(/\s+/g, " ").trim();
  if (!name || !text) return "";
  return `${name}. ${text}`;
}

function buildClassInfoPanels(raw = {}, classData = {}) {
  const quality = raw.quality || {};
  const subclasses = Array.isArray(classData.subclasses_round1) ? classData.subclasses_round1 : [];
  return [
    { label: "EN", value: raw.en_name || classData.en_name || "—" },
    { label: "Источник", value: raw.source || "—" },
    { label: "Тип", value: "Класс" },
    { label: "Кость хитов", value: classData.hit_die || "—" },
    { label: "Подклассов", value: String(subclasses.length || quality.subclass_count || "—") },
  ];
}

function convertClassToBestiariEntry(raw = {}) {
  const sourceTags = Array.isArray(raw.source_tags) ? raw.source_tags.map(String).filter(Boolean) : [];
  const sections = Array.isArray(raw.sections) ? raw.sections : [];
  const rawClassData = raw.class_data && typeof raw.class_data === "object" ? raw.class_data : {};
  const features = Array.isArray(rawClassData.features_round1) ? rawClassData.features_round1 : [];
  const subclasses = Array.isArray(rawClassData.subclasses_round1) ? rawClassData.subclasses_round1 : [];
  const spellRefs = Array.isArray(raw.spell_refs_round1)
    ? raw.spell_refs_round1.filter((ref) => ref?.path && ref.path !== "/spells/")
    : [];

  const title = raw.ru_name || raw.title_ru || raw.title || "Без названия";
  const enName = raw.en_name || raw.title_en || "";
  const slug = raw.slug || makeId(title);
  const source = raw.source || "DnD.su";
  const sourceUrl = raw.source_url || raw.url || "";
  const intro = Array.isArray(raw.intro_paragraphs)
    ? raw.intro_paragraphs.map((item) => String(item || "").replace(/\s+/g, " ").trim()).filter(Boolean)
    : [];

  const summary = shortenForSummary(intro[0] || "", 420);
  const fullDescription = sections
    .map((section) => classSectionToLine(section, 4))
    .filter(Boolean)
    .filter((line) => !line.startsWith("Комментарии:") && !line.startsWith("Галерея:"))
    .slice(0, 32);

  const featureLines = [];
  const seen = new Set();
  for (const feature of features) {
    const line = normalizeClassFeatureLine(feature);
    const key = line.toLowerCase().slice(0, 220);
    if (!line || seen.has(key)) continue;
    seen.add(key);
    featureLines.push(line);
  }

  const classData = {
    ru_name: title,
    en_name: enName,
    source_tags: sourceTags,
    source_path: raw.source_path || raw.path || "",
    hit_die: rawClassData.hit_die || "",
    progression_tables_round1: Array.isArray(rawClassData.progression_tables_round1) ? rawClassData.progression_tables_round1 : [],
    features_round1: features,
    subclasses_round1: subclasses,
    spell_refs_round1: spellRefs,
    quality: raw.quality || {},
    ui_hints: rawClassData.ui_hints || { subclass_display: "horizontal_tabs" },
  };

  return {
    id: raw.id || `class-${slug}`,
    category: "classes",
    title,
    subtitle: "Класс D&D 5e",
    tags: ["класс", "dnd.su", ...sourceTags],
    source,
    source_url: sourceUrl,
    summary,
    body: intro.slice(0, 3),
    full_description: fullDescription.length ? fullDescription : intro.slice(1),
    related: spellRefs.map((ref) => ref.title).filter(Boolean),
    player_visible: raw.visibility?.player_summary !== false,
    gm_only: false,
    info_panels: buildClassInfoPanels(raw, classData),
    mechanics: {
      short_rules: featureLines.slice(0, 16),
      examples: [],
    },
    class_data: classData,
    review_status: raw.review_status || "needs_cleaning",
    raw_fields: raw.raw_fields && typeof raw.raw_fields === "object" ? raw.raw_fields : null,
  };
}


function isMonsterSeedItem(item = {}) {
  return item?.type === "monster" ||
    item?.entity_type === "monster" ||
    item?.category === "monsters" ||
    Boolean(item?.monster_data) ||
    Boolean(item?.statblock?.challenge || item?.statblock?.armor_class || item?.statblock?.hit_points || item?.actions || item?.legendary_actions || item?.mythic_actions);
}

function normalizeMonsterEntryList(value = []) {
  return normalizeMonsterNamedEntries(value).map((item) => {
    if (typeof item === "string") return item;
    return {
      name: safeText(item.name || item.title || "Элемент"),
      text: safeText(item.text || item.body || item.description || ""),
      raw_lines: Array.isArray(item.raw_lines) ? item.raw_lines.map(String).filter(Boolean) : [],
      damage_types_detected: Array.isArray(item.damage_types_detected) ? item.damage_types_detected : [],
      conditions_detected: Array.isArray(item.conditions_detected) ? item.conditions_detected : [],
    };
  });
}

function buildMonsterInfoPanels(raw = {}, statblock = {}) {
  const panels = [];
  const push = (label, value) => {
    const safe = Array.isArray(value) ? value.join(", ") : String(value || "").replace(/\s+/g, " ").trim();
    if (safe) panels.push({ label, value: safe });
  };

  const challenge = statblock.challenge && typeof statblock.challenge === "object" ? statblock.challenge : {};
  const sta = statblock.size_type_alignment && typeof statblock.size_type_alignment === "object" ? statblock.size_type_alignment : {};

  push("EN", raw.en_name);
  push("Источник", raw.source_code || raw.source_book || raw.source);
  push("Опасность", challenge.value || raw.cr || raw.challenge_rating);
  push("КД", statblock.armor_class || statblock.ac);
  push("Хиты", statblock.hit_points || statblock.hp);
  push("Скорость", statblock.speed);
  push("Размер/тип", sta.raw || [sta.size, sta.type].filter(Boolean).join(" "));
  push("Языки", statblock.languages);

  return panels;
}

function convertMonsterToBestiariEntry(raw = {}) {
  const title = safeText(raw.title || raw.ru_name || raw.name, "Безымянный монстр");
  const enName = safeText(raw.en_name || raw.title_en);
  const sourceCode = safeText(raw.source_code || raw.source || "");
  const source = safeText(raw.source || (sourceCode ? `DnD.su / ${sourceCode}` : "DnD.su / Бестиарий"));
  const sourceUrl = safeText(raw.source_url || raw.url || raw.sourceUrl);
  const rawStatblock = raw.statblock && typeof raw.statblock === "object" ? raw.statblock : {};
  const challenge = rawStatblock.challenge && typeof rawStatblock.challenge === "object" ? rawStatblock.challenge : {};
  const monsterXpText = getMonsterXpTextFromSources(raw, challenge);
  const normalizedChallenge = {
    ...(challenge && typeof challenge === "object" ? challenge : {}),
    value: safeText(challenge.value || raw.cr || raw.challenge_rating || rawStatblock.cr || rawStatblock.challenge_rating),
    xp: monsterXpText || safeText(challenge.xp || challenge.experience || raw.xp || raw.experience),
    raw: safeText(challenge.raw || raw.challenge_text || rawStatblock.challenge_raw),
  };
  const sta = rawStatblock.size_type_alignment && typeof rawStatblock.size_type_alignment === "object" ? rawStatblock.size_type_alignment : {};
  const crText = challenge.value ? `CR ${challenge.value}` : safeText(raw.cr || rawStatblock.cr || "CR ?");
  const typeBits = sta.raw || [sta.size, sta.type, sta.alignment].filter(Boolean).join(" ");
  const description = normalizeTextBlock(raw.description_paragraphs || raw.full_description || raw.body);
  const summary = safeText(raw.summary || description[0] || "");
  const traits = normalizeMonsterEntryList(raw.traits || rawStatblock.traits || []);
  const actions = normalizeMonsterEntryList(raw.actions || rawStatblock.actions || []);
  const bonusActions = normalizeMonsterEntryList(raw.bonus_actions || rawStatblock.bonus_actions || []);
  const reactions = normalizeMonsterEntryList(raw.reactions || rawStatblock.reactions || []);
  let legendaryActions = normalizeMonsterEntryList(raw.legendary_actions || rawStatblock.legendary_actions || []);
  let mythicActions = normalizeMonsterEntryList(raw.mythic_actions || rawStatblock.mythic_actions || []);
  const lairActions = normalizeMonsterEntryList(raw.lair_actions || rawStatblock.lair_actions || []);
  const lairEffects = normalizeMonsterEntryList(raw.lair_effects || rawStatblock.lair_effects || []);
  const regionalEffects = normalizeMonsterEntryList(raw.regional_effects || rawStatblock.regional_effects || []);
  const supplementalEntries = [];
  const legendarySplit = splitMonsterEntriesAtSupplementalBreak(legendaryActions);
  legendaryActions = legendarySplit.main;
  supplementalEntries.push(...legendarySplit.supplemental.map((item) => ({ ...item, source_section: "legendary_actions" })));
  const mythicSplit = splitMonsterEntriesAtSupplementalBreak(mythicActions);
  mythicActions = mythicSplit.main;
  supplementalEntries.push(...mythicSplit.supplemental.map((item) => ({ ...item, source_section: "mythic_actions" })));
  const statblock = {
    ...rawStatblock,
    challenge: normalizedChallenge,
    traits,
    actions,
    bonus_actions: bonusActions,
    reactions,
    legendary_actions: legendaryActions,
    mythic_actions: mythicActions,
    lair_actions: lairActions,
    lair_effects: lairEffects,
    regional_effects: regionalEffects,
  };
  const review = raw.review && typeof raw.review === "object" ? raw.review : null;
  const quality = raw.quality && typeof raw.quality === "object" ? raw.quality : null;
  const detected = raw.detected && typeof raw.detected === "object" ? raw.detected : {};

  return {
    id: raw.id || makeStableMonsterId(title, enName, sourceCode),
    category: "monsters",
    title,
    subtitle: safeText(raw.subtitle || [crText, typeBits, sourceCode].filter(Boolean).join(" • ")),
    tags: Array.isArray(raw.tags) ? raw.tags : ["monster", "bestiary", sourceCode, sta.type, challenge.value ? `cr-${challenge.value}` : ""].filter(Boolean),
    source,
    source_url: sourceUrl,
    summary: shortenForSummary(summary, 360),
    body: description.length ? description.slice(0, 1) : [summary],
    full_description: description.slice(1),
    related: [],
    player_visible: raw.player_visible !== false,
    gm_only: raw.gm_only === true,
    info_panels: Array.isArray(raw.info_panels) ? raw.info_panels : buildMonsterInfoPanels(raw, rawStatblock),
    statblock,
    monster_data: {
      ru_name: title,
      en_name: enName,
      source_code: sourceCode,
      source_book: raw.source_book || "",
      source_group: raw.source_group || "",
      detected,
      quality,
      review,
      section_buckets: raw.section_buckets || null,
      supplemental_entries: supplementalEntries,
      site_noise_count: Array.isArray(raw.site_noise_lines) ? raw.site_noise_lines.length : 0,
    },
    review,
    quality,
    section_buckets: raw.section_buckets || null,
    site_noise_lines: Array.isArray(raw.site_noise_lines) ? raw.site_noise_lines : [],
    review_status: review?.needs_review ? review.priority || "needs_review" : safeText(raw.review_status || "parsed_round1"),
    raw_fields: raw.raw && typeof raw.raw === "object" ? raw.raw : (raw.raw_fields && typeof raw.raw_fields === "object" ? raw.raw_fields : null),
  };
}

function makeStableMonsterId(title = "", enName = "", sourceCode = "") {
  const raw = ["monster", sourceCode, title, enName].filter(Boolean).join("-");
  const slug = raw
    .toLowerCase()
    .replace(/[^a-zа-яё0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
  return slug || makeId("monster");
}


function getItemNameRu(raw = {}) {
  if (raw.ru_name) return safeText(raw.ru_name);
  if (raw.name && typeof raw.name === "object") return safeText(raw.name.ru || raw.name.en || raw.name.original);
  return safeText(raw.name || raw.title || "Предмет");
}

function getItemNameEn(raw = {}) {
  if (raw.en_name) return safeText(raw.en_name);
  if (raw.name && typeof raw.name === "object") return safeText(raw.name.en || raw.name.original);
  return "";
}

function isItemSeedItem(raw = {}) {
  return (
    raw?.entity_type === "item" ||
    raw?.source_family === "dndsu_phb" ||
    raw?.source_family === "dndsu_magic_items" ||
    raw?.source?.family === "dndsu_magic_items" ||
    raw?.metadata?.source_family === "dndsu_magic_items" ||
    raw?.ui_category ||
    raw?.item_data
  );
}

function formatItemPrice(raw = {}) {
  const price = raw.price || raw.item_data?.price || {};
  if (price.raw) return safeText(price.raw);
  if (price.gp !== undefined && price.gp !== null) return `${price.gp} зм`;
  if (price.value !== undefined && price.value !== null) return `${price.value} зм`;
  if (price.average_gp !== undefined && price.average_gp !== null) return `${price.average_gp} зм`;
  if (price.range_min_gp !== undefined && price.range_min_gp !== null && price.range_max_gp !== undefined && price.range_max_gp !== null) {
    return `${price.range_min_gp}–${price.range_max_gp} зм`;
  }
  if (price.range_min_gp !== undefined && price.range_min_gp !== null) return `от ${price.range_min_gp} зм`;
  if (raw.value_gp !== undefined && raw.value_gp !== null) return `${raw.value_gp} зм`;
  return "";
}

function formatItemWeight(raw = {}) {
  const weight = raw.weight || raw.item_data?.weight || {};
  if (weight.raw) return safeText(weight.raw);
  if (weight.lb !== undefined && weight.lb !== null) return `${weight.lb} фнт.`;
  if (raw.weight_lb !== undefined && raw.weight_lb !== null) return `${raw.weight_lb} фнт.`;
  return "";
}

function convertItemToBestiariEntry(raw = {}) {
  const title = getItemNameRu(raw);
  const enName = getItemNameEn(raw);
  const uiCategory = safeText(raw.ui_category || raw.item_data?.ui_category || "Предметы");
  const displayGroup = safeText(raw.display_group || raw.item_data?.display_group || "Снаряжение");
  const subtype = safeText(raw.item_subtype || raw.item_data?.item_subtype || raw.source_category_clean || raw.source_category || "item");
  const sourceCode = safeText(raw.source_code || raw.source?.source_code || raw.source?.book || raw.source?.code || raw.source_book || raw.item_data?.source_code || "source");
  const sourceFamily = safeText(raw.source_family || raw.source?.family || raw.metadata?.source_family || raw.item_data?.source_family || "dndsu_phb");
  const rarityLabel = raw.rarity_visual?.label || raw.rarity_display || raw.rarity || raw.rarity_key || raw.item_data?.rarity || "Обычный";
  const rarity = safeText(rarityLabel);
  const rarityColor = raw.rarity_color || raw.rarity_visual?.color || raw.item_data?.rarity_color || "";
  const priceText = formatItemPrice(raw);
  const weightText = formatItemWeight(raw);
  const descriptionFull = raw.description_full || {};
  const descriptionValue =
    descriptionFull.raw_text ||
    (typeof raw.description === "string" ? raw.description : raw.description?.raw_text) ||
    raw.full_description ||
    raw.body ||
    [];
  const descriptionLines = normalizeTextBlock(descriptionValue);
  const mechanicsText =
    descriptionFull.mechanics_text ||
    (typeof raw.description === "object" ? raw.description?.mechanics_text || raw.description?.mechanics : null) ||
    raw.mechanics?.short_rules ||
    raw.mechanics?.rules ||
    raw.mechanics?.text ||
    [];
  const mechanics = normalizeTextBlock(mechanicsText);
  const summary = safeText(
    raw.summary ||
      (typeof raw.description === "object" ? raw.description?.summary : "") ||
      descriptionFull.summary ||
      descriptionLines[0]
  ) || [uiCategory, displayGroup, priceText, weightText].filter(Boolean).join(" • ");
  const bodyLines = descriptionLines.length ? descriptionLines : (mechanics.length ? mechanics : [summary].filter(Boolean));
  const rawLineCount = normalizeTextBlock(raw.raw_preserved?.page_lines || raw.raw_preserved?.description_lines || bodyLines).length;
  const attunement = raw.equip?.attunement || raw.attunement || raw.item_data?.equip?.attunement || null;
  const attunementRequired = Boolean(attunement?.required || attunement === true || raw.attunement_required === true);
  const attunementLabel = attunementRequired ? (attunement?.source_text || attunement?.raw || "Да") : "Нет";
  const tags = [
    "item",
    sourceFamily === "dndsu_magic_items" ? "magic-item" : "phb",
    sourceFamily,
    sourceCode,
    uiCategory,
    displayGroup,
    subtype,
    rarity,
    rarityColor,
    ...(Array.isArray(raw.tags) ? raw.tags : []),
    ...(Array.isArray(raw.keywords) ? raw.keywords : []),
  ].filter(Boolean);

  return normalizeEntry({
    id: safeText(raw.id, makeId("item")),
    category: "items",
    title,
    subtitle: [uiCategory, displayGroup, rarity, priceText, weightText].filter(Boolean).join(" • "),
    tags,
    source: [sourceFamily, sourceCode].filter(Boolean).join(" / "),
    source_url: raw.source_url || raw.url || raw.source?.url || raw.links?.source_links?.[0]?.url || "",
    summary,
    body: bodyLines,
    full_description: [],
    related: [enName].filter(Boolean),
    quality: {
      line_count: rawLineCount || bodyLines.length || 0,
      raw_source: sourceFamily,
      preserved: Boolean(raw.raw_preserved || bodyLines.length),
    },
    section_buckets: raw.mechanics?.section_buckets || null,
    site_noise_lines: Array.isArray(raw.raw_preserved?.site_noise_lines) ? raw.raw_preserved.site_noise_lines : [],
    item_data: {
      type: [uiCategory, displayGroup, subtype].filter(Boolean).join(" / "),
      ui_category: uiCategory,
      display_group: displayGroup,
      item_subtype: subtype,
      source_category_raw: raw.source_category_raw || null,
      source_category_clean: raw.source_category_clean || null,
      rarity,
      rarity_key: raw.rarity || raw.rarity_key || null,
      rarity_color: rarityColor || null,
      rarity_rank: raw.rarity_rank ?? null,
      rarity_visual: raw.rarity_visual || null,
      source_family: sourceFamily,
      source_code: sourceCode,
      price: raw.price || null,
      price_raw: priceText,
      value_gp: raw.price?.gp ?? raw.price?.value ?? raw.price?.average_gp ?? raw.value_gp ?? null,
      weight: raw.weight || null,
      weight_raw: weightText,
      weight_lb: raw.weight?.lb ?? raw.weight_lb ?? null,
      slot: raw.equip?.slot || raw.slot || "—",
      attunement: attunementLabel,
      armor: raw.armor || null,
      weapon: raw.weapon || null,
      tool: raw.tool || null,
      equip: raw.equip || null,
      use: raw.use || null,
      flags: raw.flags || null,
      review: raw.review || null,
      mechanics: raw.mechanics && typeof raw.mechanics === "object" ? raw.mechanics : null,
      links: raw.links && typeof raw.links === "object" ? raw.links : null,
      raw_preserved: raw.raw_preserved && typeof raw.raw_preserved === "object" ? raw.raw_preserved : null,
      properties: [
        ...(raw.weapon?.properties_raw ? [raw.weapon.properties_raw] : []),
        ...(Array.isArray(raw.weapon?.properties) ? raw.weapon.properties : []),
        ...(Array.isArray(raw.tool?.contents_guess) ? raw.tool.contents_guess.slice(0, 8) : []),
        ...(raw.price?.raw ? [`Цена источника: ${raw.price.raw}`] : []),
        ...(attunementRequired ? [`Настройка: ${attunementLabel}`] : []),
      ].filter(Boolean),
    },
    review: raw.review || null,
    raw_fields: raw,
  });
}

function convertUnknownSeedItemToBestiariEntry(item = {}) {
  if (isMonsterSeedItem(item)) return convertMonsterToBestiariEntry(item);
  if (isDeitySeedItem(item)) return convertDeityToBestiariEntry(item);
  if (isRaceSeedItem(item)) return convertRaceToBestiariEntry(item);
  if (isClassSeedItem(item)) return convertClassToBestiariEntry(item);
  if (isItemSeedItem(item)) return convertItemToBestiariEntry(item);
  return item;
}

function extractBestiariEntriesFromSeed(payload) {
  if (!payload) return [];

  if (Array.isArray(payload)) {
    return payload.map(convertUnknownSeedItemToBestiariEntry);
  }

  if (Array.isArray(payload.entries)) {
    return payload.entries.map(convertUnknownSeedItemToBestiariEntry);
  }

  if ((payload.entity_type === "monster_collection" || payload.entity_type === "bestiari_preview_collection") && Array.isArray(payload.items)) {
    return payload.items.map(convertMonsterToBestiariEntry);
  }

  if (payload.entity_type === "deity" && Array.isArray(payload.items)) {
    return payload.items.map(convertDeityToBestiariEntry);
  }

  if (payload.entity_type === "race_collection" && Array.isArray(payload.items)) {
    return payload.items.map(convertRaceToBestiariEntry);
  }

  if (payload.entity_type === "class_collection" && Array.isArray(payload.items)) {
    return payload.items.map(convertClassToBestiariEntry);
  }

  if ((payload.entity_type === "item_collection" || ["dndsu_phb", "dndsu_magic_items"].includes(payload.metadata?.source_family)) && Array.isArray(payload.items)) {
    return payload.items.map(convertItemToBestiariEntry);
  }

  if (Array.isArray(payload.items)) {
    return payload.items.map(convertUnknownSeedItemToBestiariEntry);
  }

  return [];
}

async function loadFirstAvailableBestiariSeed(urls = [], label = "seed") {
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: "default" });
      if (!res.ok) continue;
      const payload = await res.json();
      const entries = extractBestiariEntriesFromSeed(payload);
      if (entries.length) {
        console.info(`[bestiari] loaded ${entries.length} ${label} entries from ${url}`);
        return entries;
      }
    } catch (err) {
      console.debug(`[bestiari] ${label} seed unavailable: ${url}`, err);
    }
  }

  return [];
}

const BESTIARI_SEED_GROUPS = [
  { category: "monsters", label: "monster", urls: BESTIARI_MONSTER_SEED_URLS },
  { category: "gods", label: "deity", urls: BESTIARI_DEITY_SEED_URLS },
  { category: "races", label: "race", urls: BESTIARI_RACE_SEED_URLS },
  { category: "backgrounds", label: "background", urls: BESTIARI_BACKGROUND_SEED_URLS },
  { category: "classes", label: "class", urls: BESTIARI_CLASS_SEED_URLS },
  { category: "factions", label: "faction", urls: BESTIARI_FACTION_SEED_URLS },
  { category: "conditions", label: "condition", urls: BESTIARI_CONDITION_SEED_URLS },
  { category: "mechanics", label: "mechanic", urls: BESTIARI_MECHANIC_SEED_URLS },
  { category: "lore", label: "lore", urls: BESTIARI_LORE_SEED_URLS },
  { category: "locations", label: "location", urls: BESTIARI_LOCATION_SEED_URLS },
  { category: "spells", label: "spell", urls: BESTIARI_SPELL_SEED_URLS },
  { category: "feats", label: "feat", urls: BESTIARI_FEAT_SEED_URLS },
  { category: "items", label: "item", urls: BESTIARI_ITEM_SEED_URLS },
  { category: "items", label: "magic item", urls: BESTIARI_MAGIC_ITEM_SEED_URLS },
];

function getBestiariSeedCategories() {
  return [...new Set(BESTIARI_SEED_GROUPS.map((group) => group.category))];
}

function getBestiariSeedGroupsForCategory(category) {
  return BESTIARI_SEED_GROUPS.filter((group) => group.category === category);
}

function isBestiariSeedCategoryLoaded(category) {
  if (category === "events") category = "lore";
  if (!category || category === "all") return BESTIARI_STATE.allSeedCategoriesLoaded === true;
  return BESTIARI_STATE.loadedSeedCategories instanceof Set && BESTIARI_STATE.loadedSeedCategories.has(category);
}

function isBestiariSeedCategoryLoading(category) {
  if (category === "events") category = "lore";
  if (!category || category === "all") {
    return BESTIARI_STATE.loadingSeedCategories instanceof Set && BESTIARI_STATE.loadingSeedCategories.size > 0;
  }
  return BESTIARI_STATE.loadingSeedCategories instanceof Set && BESTIARI_STATE.loadingSeedCategories.has(category);
}

function markBestiariSourceAsLazySeed() {
  const current = String(BESTIARI_STATE.source || "");
  if (current.includes("lazy-seed")) return;
  BESTIARI_STATE.source = current && current !== "empty" ? `${current} + lazy-seed` : "lazy-seed";
}

function mergeEntriesIntoBestiariState(entries = []) {
  if (!Array.isArray(entries) || !entries.length) return;
  BESTIARI_STATE.entries = mergeEntryLists(BESTIARI_STATE.entries || [], entries);
  markBestiariSourceAsLazySeed();
}

async function loadBestiariSeedCategory(category, options = {}) {
  if (category === "events") category = "lore";
  if (!category || category === "all") return [];
  if (isBestiariSeedCategoryLoaded(category)) return [];

  if (BESTIARI_STATE.seedCategoryPromises instanceof Map && BESTIARI_STATE.seedCategoryPromises.has(category)) {
    return BESTIARI_STATE.seedCategoryPromises.get(category);
  }

  const groups = getBestiariSeedGroupsForCategory(category);
  if (!groups.length) {
    BESTIARI_STATE.loadedSeedCategories.add(category);
    return [];
  }

  BESTIARI_STATE.loadingSeedCategories.add(category);
  const promise = (async () => {
    const loadedGroups = await Promise.all(
      groups.map((group) => loadFirstAvailableBestiariSeed(group.urls, group.label))
    );
    const entries = loadedGroups.flat().map(normalizeEntry);
    mergeEntriesIntoBestiariState(entries);
    BESTIARI_STATE.loadedSeedCategories.add(category);
    return entries;
  })();

  BESTIARI_STATE.seedCategoryPromises.set(category, promise);

  try {
    const result = await promise;
    if (options.renderWhenDone) {
      if (!BESTIARI_STATE.selectedId) BESTIARI_STATE.selectedId = getVisibleEntries()[0]?.id || "";
      renderCodex({ preserveScroll: true, preserveFocus: true });
    }
    return result;
  } catch (err) {
    console.warn(`[bestiari] lazy category failed: ${category}`, err);
    return [];
  } finally {
    BESTIARI_STATE.loadingSeedCategories.delete(category);
    BESTIARI_STATE.seedCategoryPromises.delete(category);
  }
}

async function loadBestiariSeedCategories(categories = [], options = {}) {
  const unique = [...new Set((categories || []).filter((category) => category && category !== "all"))];
  if (!unique.length) return [];
  const renderWhenDone = options.renderWhenDone === true;
  const loaded = await Promise.all(
    unique.map((category) => loadBestiariSeedCategory(category, { ...options, renderWhenDone: false }))
  );
  const result = loaded.flat();
  if (renderWhenDone) {
    if (!BESTIARI_STATE.selectedId) BESTIARI_STATE.selectedId = getVisibleEntries()[0]?.id || "";
    renderCodex({ preserveScroll: true, preserveFocus: true });
  }
  return result;
}

async function loadAllBestiariSeedCategories(options = {}) {
  if (BESTIARI_STATE.allSeedCategoriesLoaded) return [];
  const categories = getBestiariSeedCategories();
  const loaded = await loadBestiariSeedCategories(categories, {...options, renderWhenDone:false});
  const stillLoading = categories.some((category) => isBestiariSeedCategoryLoading(category));
  const allLoaded = categories.every((category) => isBestiariSeedCategoryLoaded(category));
  BESTIARI_STATE.allSeedCategoriesLoaded = allLoaded && !stillLoading;
  if (options.renderWhenDone && BESTIARI_STATE.category === "all" && !BESTIARI_STATE.detailOpen) {
    if (BESTIARI_STATE.query && !BESTIARI_STATE.explicitCatalogChoice) BESTIARI_STATE.selectedId = "";
    renderCodex({preserveFocus:true, preserveScroll:true});
  }
  return loaded;
}

async function ensureBestiariSeedsForCurrentView(options = {}) {
  const category = BESTIARI_STATE.category || "all";
  const query = String(BESTIARI_STATE.query || "").trim();

  if (category === "events") return loadBestiariSeedCategories(["lore","gods"], options);
  if (["locations","factions"].includes(category)) {
    return loadBestiariSeedCategories(["locations", "factions"], options);
  }
  if (category && category !== "all") {
    return loadBestiariSeedCategory(category, options);
  }

  // В режиме "Все" не тянем весь справочник сразу.
  // Но если пользователь реально ищет по всем разделам, после двух символов
  // догружаем остальные seed-файлы фоном и перерисовываем список.
  if (query.length >= 2) {
    return loadAllBestiariSeedCategories(options);
  }

  return [];
}

function queueInitialBestiariSeedWarmup() {
  window.setTimeout(() => {
    loadBestiariSeedCategories(BESTIARI_INITIAL_LAZY_CATEGORIES).then(() => {
      if (!BESTIARI_STATE.detailOpen) renderCodex({ preserveScroll: true, preserveFocus: true });
    });
  }, 0);
}

async function loadExternalBestiariSeeds() {
  // Совместимость для старого кода/отладки: полная загрузка всех seed-файлов.
  // Основной путь теперь ленивый: loadBestiariSeedCategory / ensureBestiariSeedsForCurrentView.
  return loadAllBestiariSeedCategories();
}

function mergeEntryLists(...lists) {
  const map = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const entry = normalizeEntry(raw);
      if (!entry.id) continue;
      map.set(entry.id, entry);
    }
  }
  return [...map.values()];
}


function saveLocalEntries() {
  try {
    localStorage.setItem(getStorageKey(), JSON.stringify({ entries: BESTIARI_STATE.entries || [] }));
  } catch (_) {}
}

function loadLocalEntries() {
  try {
    const raw = localStorage.getItem(getStorageKey());
    const parsed = tryParseJson(raw);
    if (parsed && Array.isArray(parsed.entries)) return parsed.entries;
  } catch (_) {}
  return null;
}

function ensureEntries() {
  if (!Array.isArray(BESTIARI_STATE.entries)) BESTIARI_STATE.entries = [];
}

const LORE_TOPICS = [
  ["Миры и география", ["setting","world","world_lore","continent","region_context","region_lore"]],
  ["Планы существования", ["cosmology","cosmology_lore"]],
  ["Магия", ["magic_lore","character_lore"]],
  ["Народы и культура", ["people_lore","culture_lore","data_model_lore"]],
  ["Общество", ["social_lore"]],
  ["Существа и проклятия", ["creature_lore","curse_lore"]],
  ["История и руины", ["history_lore","adventure_lore"]],
  ["Религия", ["religion_lore"]]
];
function loreTopic(entry) {
  return LORE_TOPICS.find(([,kinds]) => kinds.includes(entry.lore_data?.kind))?.[0] || "Другие статьи";
}
function renderLoreTopics() {
  const counts = new Map();
  for (const entry of BESTIARI_STATE.entries) {
    if (entry.category !== "lore" || !canViewCodexEntry(entry)) continue;
    const topic = loreTopic(entry);
    counts.set(topic, (counts.get(topic) || 0) + 1);
  }
  return `<select id="loreTopic" aria-label="Тема статьи"><option value="">Все темы</option>
    ${[...counts].sort(([a],[b]) => a.localeCompare(b,"ru")).map(([topic,count]) =>
      `<option value="${escapeHtml(topic)}" ${BESTIARI_STATE.loreTopic === topic ? "selected" : ""}>${escapeHtml(topic)} · ${count}</option>`).join("")}</select>`;
}

function getBestiariSearchText(entry = {}) {
  const cacheKey = entry.lore_data && BESTIARI_STATE.role === "gm" ? "_gmSearchText" : "_searchText";
  if (typeof entry[cacheKey] === "string") return entry[cacheKey];

  const haystack = [
    entry.title,
    entry.subtitle,
    entry.summary,
    entry.location_data?.en_name,
    entry.condition_data?.en_name,
    entry.mechanic_data?.en_name,
    entry.feat_data?.en_name,
    entry.faction_data?.en_name,
    ...historySearchTerms(entry),
    ...(entry.body || []),
    ...(entry.lore_data ? [loreTopic(entry), entry.lore_data.en_name,
      ...entry.full_description.filter(text => text.startsWith("Что это:")),
      ...(entry.lore_data.player_takeaways || []),
      ...(BESTIARI_STATE.role === "gm" ? entry.lore_data.gm_hooks || [] : [])] : entry.full_description || []),
    ...(entry.tags || []),
    ...(entry.related || []),
    ...(entry.deity_data?.portfolio || []),
    ...(entry.deity_data?.worshippers || []),
    ...(entry.deity_data?.allies || []),
    ...(entry.deity_data?.enemies || []),
    ...(entry.deity_data?.domains_5e_candidate || []),
    ...(entry.deity_data?.domains_legacy_raw || []),
  ]
    .join(" ")
    .toLowerCase();

  // Кэшируем поисковую строку, чтобы ввод в поиске не пересобирал большой текст заново.
  entry[cacheKey] = haystack;
  return haystack;
}

function canViewCodexEntry(entry) {
  return BESTIARI_STATE.role === "gm" || (!entry.gm_only && entry.player_visible !== false);
}

const ITEM_SYMBOLS = {
  "Броня": "M12 2 3 6v6q1 7 9 10 8-3 9-10V6ZM12 3v18M4 10h16",
  "Оружие": "M7 14 17 4l5-2-2 5L10 17M4 12l8 8M3 21l5-5",
  "Украшения": "M7 8 4 5l3-3h10l3 3-3 3ZM9 3l3 5 3-5M7 9a7 7 0 1 0 10 0",
  "Одежда": "M8 3 2 7l3 5 3-2-1 11h10l-1-11 3 2 3-5-6-4q-4 6-8 0Z",
  "Зелья-Яды": "M8 3h8M10 3v6L4 18q-1 3 2 3h12q3 0 2-3l-6-9V3M7 14q4-2 10 0",
  "Инструменты": "M14 4q-5 2-3 7l-8 8 2 2 8-8q7 2 8-6l-4 3-3-3 2-4Z",
  "Свитки": "M5 18V5q0-2 2-2h12q3 0 2 4h-4V5q0-2 2-2M17 7v12q0 2-2 2H5q-3 0-3-4h11q0 4 2 4M8 8h6M8 12h5",
  "Книги-Записки": "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1Zm0 0v14",
  "Стрелы-Гранаты": "M2 22 21 3M14 5l7-2-2 7M3 16v5h5M7 12v5h5",
  "Припасы": "M5 20V9q0-5 7-5t7 5v11ZM9 4V2h6v2M5 10h14M9 14h6v6H9Z",
  "Остальное": "M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10"
};
const ITEM_TONES = new Map([
  ["Обычный", "#b6c4ca"], ["Необычный", "#8ad699"], ["Редкий", "#85bfff"],
  ["Очень редкий", "#d0a2ff"], ["Легендарный", "#ffcb68"], ["Артефакт", "#ff927e"]
]);
function itemGroup(entry) {
  return entry.item_data?.ui_category || "Остальное";
}
function itemSymbol(entry) {
  const path = ITEM_SYMBOLS[itemGroup(entry)] || ITEM_SYMBOLS["Остальное"];
  return `<svg class="catalog-symbol" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>`;
}
function renderItemFilters() {
  const items = BESTIARI_STATE.entries.filter(e => e.category === "items" && canViewCodexEntry(e));
  function options(values, selected) {
    return [...new Set(values.filter(Boolean))].sort((a,b) => a.localeCompare(b,"ru")).map(value =>
      `<option value="${escapeHtml(value)}" ${selected === value ? "selected" : ""}>${escapeHtml(value)}</option>`).join("");
  }
  return `<div class="catalog-item-filters">
    <select id="itemGroupFilter" aria-label="Категория предметов"><option value="">Все категории</option>${options(items.map(itemGroup), BESTIARI_STATE.itemGroup)}</select>
    <select id="itemRarityFilter" aria-label="Редкость"><option value="">Любая редкость</option>${options(items.map(e => e.item_data?.rarity), BESTIARI_STATE.itemRarity)}</select>
    <button class="btn" type="button" id="itemLayout">${BESTIARI_STATE.itemList ? "Сетка" : "Список"}</button>
  </div>`;
}

function monsterCr(entry) {
  return String(entry.statblock?.cr || entry.statblock?.level_like || entry.cr || "").replace(/^(?:CR\s*)+/i, "").trim();
}
function dangerOrder(value) {
  const [n,d = 1] = value.split("/").map(Number);
  return Number.isFinite(n/d) ? n/d : Infinity;
}
const monsterFields = {
  monsterType: ["Тип", entry => (entry.statblock?.type || "").split(" (")[0].trim()],
  monsterSize: ["Размер", entry => entry.statblock?.size === "Огромная" ? "Огромный" : entry.statblock?.size],
  monsterCr: ["Опасность", monsterCr]
};
function renderMonsterFilters() {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === "monsters" && canViewCodexEntry(e));
  return `<div class="catalog-item-filters monster-filters">
    ${Object.entries(monsterFields).map(([key,[label,read]]) => {
      const values = [...new Set(entries.map(read).filter(Boolean))];
      values.sort(key === "monsterCr" ? (a,b) => dangerOrder(a)-dangerOrder(b) : (a,b) => a.localeCompare(b,"ru"));
      return `<select id="${key}" aria-label="${label}"><option value="">${label}</option>
        ${values.map(v => `<option value="${escapeHtml(v)}" ${BESTIARI_STATE[key] === v ? "selected" : ""}>${key === "monsterCr" ? "CR " : ""}${escapeHtml(v)}</option>`).join("")}</select>`;
    }).join("")}
    <button type="button" class="btn" id="monsterLayout">${BESTIARI_STATE.monsterList ? "Сетка" : "Список"}</button>
    <button type="button" class="btn" id="monsterReset">Сбросить фильтры</button>
  </div>`;
}
const SCHOOL_MARKS = {
  "Воплощение": ["✹","#ffac73"], "Преобразование": ["✧","#a4d986"],
  "Ограждение": ["⬡","#83cfff"], "Прорицание": ["◎","#f4d28c"],
  "Вызов": ["✦","#81ded1"], "Иллюзия": ["◈","#cc9bf8"],
  "Некромантия": ["☠","#b4c989"], "Очарование": ["❃","#ef9bc4"]
};
function spellMark(data) {
  const [icon,color] = SCHOOL_MARKS[data?.school] || ["✧","#e3c88a"];
  return `<span class="school-mark" aria-hidden="true" style="--school:${color}">${icon}</span>`;
}
function spellClasses(entry) {
  const values = entry.spell_data?.classes?.length ? entry.spell_data.classes : entry.mechanics?.classes;
  return Array.isArray(values) ? values : splitCsv(values || "");
}
const spellFields = {
  spellLevelFilter: ["Уровень", e => String(e.spell_data?.level ?? "").replace(/\s+(круг|уровень)$/i, "")],
  spellSchool: ["Школа", e => e.spell_data?.school],
  spellClass: ["Класс", spellClasses],
  spellSource: ["Источник", e => e.spell_data?.source || e.spell_data?.source_code],
};
const spellFlags = {spellFocus:["Концентрация","concentration"], spellRitual:["Ритуал","ritual"]};
function deityAlignment(data) {
  const value = localizeCodexValue(data?.alignment_clean || data?.alignment_raw);
  return value === "LG NG CG LN N CN LE NE CE" ? "Требует сверки" : value;
}
const factionRegions = {"Forgotten Realms":"Забытые Королевства", "Baldur's Gate":"Врата Балдура", Waterdeep:"Уотердип", Underdark:"Подземье"};
const factionFields = {
  factionGroup: ["Группа", e => e.subtitle],
  factionScope: ["Мир и регион", e => (e.faction_data?.scope || []).map(x => factionRegions[x] || x)],
};
const godFields = {
  godPantheon: ["Пантеон", e => e.deity_data?.pantheon],
  godSphere: ["Сфера влияния", e => (e.deity_data?.portfolio || []).map(v => String(v).trim().toLowerCase())],
  godDomain: ["Возможный домен", e => (e.deity_data?.domains_5e_candidate || []).map(localizeCodexValue)],
  godAlignment: ["Мировоззрение", e => deityAlignment(e.deity_data)]
};
function matchesFields(entry, fields) {
  for (const [key,[,read]] of Object.entries(fields)) {
    const wanted = BESTIARI_STATE[key];
    if (!wanted) continue;
    const value = read(entry);
    if (Array.isArray(value) ? !value.includes(wanted) : value !== wanted) return false;
  }
  return true;
}
function matchesSpell(entry) {
  return matchesFields(entry, spellFields) && Object.entries(spellFlags).every(([key,[,field]]) => !BESTIARI_STATE[key] || entry.spell_data?.[field] === true);
}
function renderFieldOptions(entries, fields) {
  return Object.entries(fields).map(([key,[label,read]]) => {
      const values = [...new Set(entries.flatMap(read).filter(Boolean))].sort((a,b) => a.localeCompare(b,"ru",{numeric:true}));
      if (!values.length) return "";
      return `<select id="${key}" aria-label="${label}"><option value="">${label}</option>
        ${values.map(v => `<option value="${escapeHtml(v)}" ${BESTIARI_STATE[key] === v ? "selected" : ""}>${escapeHtml(key === "spellLevelFilter" ? spellLevel(v) : v)}</option>`).join("")}</select>`;
    }).join("");
}
function renderGroupFilters(category, prefix, fields) {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === category && canViewCodexEntry(e));
  return `<div class="deity-filters">
    ${renderFieldOptions(entries, fields)}
    <button type="button" id="${prefix}Layout">${BESTIARI_STATE[prefix+"List"] ? "Сетка" : "Список"}</button>
    <button type="button" id="${prefix}Reset">Сбросить</button>
  </div>`;
}
function renderSpellFilters() {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === "spells" && canViewCodexEntry(e));
  const count = [...Object.keys(spellFields), ...Object.keys(spellFlags)].filter(key => BESTIARI_STATE[key]).length;
  return `<button id="spellFilterToggle" type="button" aria-controls="spellFilters" aria-expanded="${BESTIARI_STATE.spellFiltersOpen}">Фильтры заклинаний${count ? " · " + count : ""}<span aria-hidden="true">${BESTIARI_STATE.spellFiltersOpen ? "▴" : "▾"}</span></button>
  <div class="spell-filters" id="spellFilters">
    ${renderFieldOptions(entries, spellFields)}
    ${Object.entries(spellFlags).map(([key,[label]]) => `<label><input id="${key}" type="checkbox" ${BESTIARI_STATE[key] ? "checked" : ""}>${label}</label>`).join("")}
    <button type="button" id="spellLayout">${BESTIARI_STATE.spellList ? "Сетка" : "Список"}</button>
    <button type="button" id="spellReset">Сбросить</button>
  </div>`;
}
function clearCatalogFilters() {
  BESTIARI_STATE.loreTopic = "";
  BESTIARI_STATE.itemGroup = BESTIARI_STATE.itemRarity = "";
  for (const key of [...Object.keys(monsterFields), ...Object.keys(placeFields), ...Object.keys(conditionFields), ...Object.keys(ruleFields), ...Object.keys(featFields), ...Object.keys(factionFields), ...Object.keys(godFields), ...Object.keys(spellFields)]) BESTIARI_STATE[key] = "";
  for (const key of Object.keys(spellFlags)) BESTIARI_STATE[key] = false;
}

function historicalEvent(entry) {
  return entry.lore_data ? realmHistory.get(entry.id) : null;
}
function historySearchTerms(entry) {
  const event = historicalEvent(entry);
  return event ? [event.year, historyDate(event), event.kind, event.cause, event.result, ...event.participants] : [];
}
function historyDate(event) {
  return event ? (event.start ? "С " : "") + String(event.year).replace("-", "−") + " ДР" : "Без даты";
}
function compareEvents(a,b) {
  const x = historicalEvent(a), y = historicalEvent(b);
  if (!x || !y) return Number(Boolean(y)) - Number(Boolean(x)) || a.title.localeCompare(b.title,"ru");
  return (x.year - y.year) * (BESTIARI_STATE.historyOrder === "early" ? 1 : -1);
}
function renderHistoryOrder() {
  return `<select id="historyOrder" aria-label="Порядок событий">
    <option value="early">Сначала древние</option>
    <option value="late" ${BESTIARI_STATE.historyOrder === "late" ? "selected" : ""}>Сначала недавние</option>
  </select>`;
}

function getVisibleEntries() {
  ensureEntries();
  const query = BESTIARI_STATE.query.trim().toLowerCase();
  const category = BESTIARI_STATE.category;

  const entries = BESTIARI_STATE.entries
    .filter((entry) => {
      if (!canViewCodexEntry(entry)) return false;
      if (category !== "all" && entry.category !== category && !(category === "events" && historicalEvent(entry))) return false;
      if (category === "lore" && BESTIARI_STATE.loreTopic && loreTopic(entry) !== BESTIARI_STATE.loreTopic) return false;
      if (category === "locations" && !matchesFields(entry, placeFields)) return false;
      if (category === "conditions" && !matchesFields(entry, conditionFields)) return false;
      if (category === "mechanics" && !matchesFields(entry, ruleFields)) return false;
      if (category === "feats" && !matchesFields(entry, featFields)) return false;
      if (category === "factions" && !matchesFields(entry, factionFields)) return false;
      if (category === "gods" && !matchesFields(entry, godFields)) return false;
      if (category === "spells" && !matchesSpell(entry)) return false;
      if (category === "monsters" && Object.entries(monsterFields).some(([key,[,read]]) =>
        BESTIARI_STATE[key] && read(entry) !== BESTIARI_STATE[key])) return false;
      if (category === "items") {
        if (BESTIARI_STATE.itemGroup && itemGroup(entry) !== BESTIARI_STATE.itemGroup) return false;
        if (BESTIARI_STATE.itemRarity && entry.item_data?.rarity !== BESTIARI_STATE.itemRarity) return false;
      }
      if (!query) return true;

      return getBestiariSearchText(entry).includes(query);
    })
    .sort(category === "events" ? compareEvents : (a, b) => a.title.localeCompare(b.title, "ru"));
  if (category !== "all" || BESTIARI_STATE.catalogOrder === "alpha") return entries;
  if (query) {
    const ranks = [[],[],[],[]];
    for (const entry of entries) {
      const title = entry.title.toLowerCase();
      ranks[title === query ? 0 : title.startsWith(query) ? 1 : title.includes(query) ? 2 : 3].push(entry);
    }
    return ranks.flat();
  }
  const positions = new Map(), rounds = [];
  for (const entry of entries) {
    const index = positions.get(entry.category) || 0;
    (rounds[index] ||= []).push(entry);
    positions.set(entry.category,index+1);
  }
  return rounds.flat();
}

function getSelectedEntry(entries = null) {
  const list = entries || getVisibleEntries();
  const found = list.find((entry) => entry.id === BESTIARI_STATE.selectedId);
  return found || list[0] || null;
}

function countByCategory(entries) {
  const stats = {};
  for (const entry of entries) {
    stats[entry.category] = (stats[entry.category] || 0) + 1;
    if (entry.category === "lore" && historicalEvent(entry)) stats.events = (stats.events || 0) + 1;
  }
  return stats;
}

function getAbilityMod(score) {
  const val = Number(score);
  if (!Number.isFinite(val)) return "—";
  const mod = Math.floor((val - 10) / 2);
  return mod >= 0 ? `+${mod}` : String(mod);
}

function truncateText(value, maxLength = 160) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function compactMetaChip(label, value) {
  if (!value) return "";
  return `<span class="meta-item"><b>${escapeHtml(label)}:</b> ${escapeHtml(value)}</span>`;
}

function exportJson() {
  try {
    const blob = new Blob([
      JSON.stringify({ entries: BESTIARI_STATE.entries || [] }, null, 2),
    ], { type: "application/json;charset=utf-8" });

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "dnd-trader-bestiari.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("📦 Bestiari экспортирован в JSON");
  } catch {
    showToast("Не удалось экспортировать JSON");
  }
}

function openEditor(mode, entry = null) {
  BESTIARI_STATE.editorOpen = true;
  BESTIARI_STATE.editorMode = mode;
  const base = normalizeEntry(entry || {});
  BESTIARI_STATE.draft = {
    ...base,
    body: (base.body || []).join("\n\n"),
    full_description: (base.full_description || []).join("\n\n"),
    tags: (base.tags || []).join(", "),
    related: (base.related || []).join(", "),
    statblock_text: base.statblock
      ? [
          `ac: ${base.statblock.ac || ""}`,
          `hp: ${base.statblock.hp || ""}`,
          `speed: ${base.statblock.speed || ""}`,
          `size: ${base.statblock.size || ""}`,
          `type: ${base.statblock.type || ""}`,
          `alignment: ${base.statblock.alignment || ""}`,
          `str: ${base.statblock.abilities?.str ?? 10}`,
          `dex: ${base.statblock.abilities?.dex ?? 10}`,
          `con: ${base.statblock.abilities?.con ?? 10}`,
          `int: ${base.statblock.abilities?.int ?? 10}`,
          `wis: ${base.statblock.abilities?.wis ?? 10}`,
          `cha: ${base.statblock.abilities?.cha ?? 10}`,
        ].join("\n")
      : "",
    mechanics_text: base.mechanics
      ? JSON.stringify(base.mechanics, null, 2)
      : "",
  };
}

function closeEditor() {
  BESTIARI_STATE.editorOpen = false;
  BESTIARI_STATE.draft = null;
}

function deleteEntry(entryId) {
  const entry = BESTIARI_STATE.entries.find((item) => item.id === entryId);
  if (!entry) return;

  if (!window.confirm(`Удалить запись «${entry.title}»?`)) return;

  BESTIARI_STATE.entries = BESTIARI_STATE.entries.filter((item) => item.id !== entryId);
  saveLocalEntries();
  const visible = getVisibleEntries();
  BESTIARI_STATE.selectedId = visible[0]?.id || "";
  renderCodex();
  showToast("🗑️ Запись удалена");
}

function readDraftFromForm() {
  const body = getEl("bestiariDraftBody")?.value || "";
  const fullDescription = getEl("bestiariDraftFullDescription")?.value || "";
  const mechanicsText = getEl("bestiariDraftMechanics")?.value || "";

  const mechanicsParsed = mechanicsText.trim() ? tryParseJson(mechanicsText) : null;

  return normalizeEntry({
    id: getEl("bestiariDraftId")?.value || makeId("entry"),
    category: getEl("bestiariDraftCategory")?.value || "lore",
    title: getEl("bestiariDraftTitle")?.value || "Без названия",
    subtitle: getEl("bestiariDraftSubtitle")?.value || "",
    source: getEl("bestiariDraftSource")?.value || "",
    tags: splitCsv(getEl("bestiariDraftTags")?.value || ""),
    related: splitCsv(getEl("bestiariDraftRelated")?.value || ""),
    summary: getEl("bestiariDraftSummary")?.value || "",
    body,
    full_description: fullDescription,
    player_visible: Boolean(getEl("bestiariDraftPlayerVisible")?.checked),
    gm_only: Boolean(getEl("bestiariDraftGmOnly")?.checked),
    statblock: getEl("bestiariDraftStatblock")?.value?.trim()
      ? {
          ...parseKeyValueLines(getEl("bestiariDraftStatblock")?.value || ""),
          abilities: parseKeyValueLines(getEl("bestiariDraftStatblock")?.value || ""),
        }
      : null,
    mechanics: mechanicsParsed,
  });
}

function saveDraft() {
  const draft = readDraftFromForm();
  const existingIndex = BESTIARI_STATE.entries.findIndex((entry) => entry.id === draft.id);

  if (existingIndex >= 0) {
    BESTIARI_STATE.entries.splice(existingIndex, 1, draft);
  } else {
    BESTIARI_STATE.entries.unshift(draft);
  }

  saveLocalEntries();
  BESTIARI_STATE.selectedId = draft.id;
  closeEditor();
  renderCodex();
  showToast("💾 Запись bestiari сохранена");
}

async function applyImportJson(rawJson) {
  const parsed = tryParseJson(rawJson);
  if (!parsed) {
    showToast("JSON не распознан");
    return;
  }

  let entries = [];
  if (Array.isArray(parsed)) entries = parsed;
  else if (Array.isArray(parsed.entries)) entries = parsed.entries;
  else if (Array.isArray(parsed.data)) entries = parsed.data;
  else {
    showToast("Не найден массив записей для импорта");
    return;
  }

  BESTIARI_STATE.entries = entries.map(normalizeEntry);
  saveLocalEntries();
  BESTIARI_STATE.source = "import";
  BESTIARI_STATE.selectedId = BESTIARI_STATE.entries[0]?.id || "";
  BESTIARI_STATE.importOpen = false;
  renderCodex();
  showToast("📥 Bestiari импортирован");
}


function getCategoryIcon(category) {
  const icons = {
    all: "◆",
    monsters: "☠",
    gods: "✦",
    lore: "✥",
    mechanics: "⚙",
    spells: "✧",
    items: "◈",
    feats: "✦",
    classes: "⚔",
    subclasses: "◇",
    races: "◎",
    backgrounds: "◌",
    factions: "♜",
    locations: "⌖",
    events: "✹",
    conditions: "◌",
  };
  return icons[category] || "◆";
}

function getEntryPrimaryImage(entry) {
  return String(
    entry?.image_url ||
      entry?.image ||
      entry?.portrait ||
      entry?.art ||
      entry?.media?.image ||
      entry?.media?.portrait ||
      ""
  ).trim();
}

function getEntryCrLabel(entry) {
  if (entry.category === "monsters") return monsterCr(entry) ? `CR ${monsterCr(entry)}` : "—";
  return String(
    entry?.statblock?.level_like ||
      (entry?.statblock?.cr ? `CR ${entry.statblock.cr}` : "") ||
      entry?.statblock?.cr ||
      entry?.cr ||
      spellLevel(entry?.spell_data?.level) ||
      entry?.item_data?.rarity ||
      entry?.feat_data?.source_code ||
      entry?.class_data?.hit_die ||
      (entry?.deity_data ? "Лор" : "—")
  ).trim();
}

function getEntryTypeLabel(entry) {
  return String(
    entry?.statblock?.type ||
      entry?.item_data?.display_group ||
      entry?.item_data?.type ||
      entry?.spell_data?.school ||
      entry?.feat_data?.source ||
      entry?.class_data?.primary_ability ||
      entry?.deity_data?.setting ||
      entry?.subtitle ||
      BESTIARI_CATEGORY_LABELS[entry?.category] ||
      entry?.category ||
      "Запись"
  ).trim();
}

function getEntryAlignmentLabel(entry) {
  return String(
    entry?.statblock?.alignment ||
      entry?.spell_data?.save ||
      entry?.item_data?.attunement ||
      localizeCodexValue(entry?.deity_data?.alignment_clean || entry?.deity_data?.alignment_raw) ||
      entry?.source ||
      "—"
  ).trim();
}

function getEntryTags(entry, limit = 5) {
  if (entry?.deity_data) {
    const deityTags = getDeityPublicTags(entry, limit);
    if (deityTags.length) return deityTags;
  }
  const raw = Array.isArray(entry?.tags) ? entry.tags : [];
  return raw
    .map((tag) => localizeCodexValue(tag))
    .filter((tag) => tag && !["бог", "божество", "forgotten realms", "5e14", "5e"].includes(String(tag).toLowerCase()))
    .slice(0, limit);
}

function getStatblockMetric(entry, key, fallback = "—") {
  const sb = entry?.statblock || {};
  const value = sb[key];
  if (Array.isArray(value)) return value.join(", ") || fallback;
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function renderBestiariDrawer(title, content, options = {}) {
  if (!content) return "";
  const openAttr = options.open ? " open" : "";
  const icon = options.icon || "✦";
  const meta = options.meta ? `<span class="bestiari-ref-drawer-meta">${escapeHtml(options.meta)}</span>` : "";
  return `
    <details class="bestiari-ref-drawer ${options.className || ""}"${openAttr}>
      <summary>
        <span aria-hidden="true" class="bestiari-ref-drawer-icon">${escapeHtml(icon)}</span>
        <span class="bestiari-ref-drawer-title">${escapeHtml(title)}</span>
        ${meta}
      </summary>
      <div class="bestiari-ref-drawer-body">
        ${content}
      </div>
    </details>
  `;
}

function renderBestiariInfoGrid(items, className = "", renderValue = escapeHtml, renderLabel = escapeHtml) {
  const safeItems = (items || []).filter((item) => item && item.value !== undefined && item.value !== null && item.value !== "");
  if (!safeItems.length) return "";
  return `
    <div class="bestiari-ref-info-grid ${className}">
      ${safeItems.map((item) => `
        <div class="bestiari-ref-info-tile">
          <span>${renderLabel(item.label || "—")}</span>
          <strong>${renderValue(item.value || "—")}</strong>
        </div>
      `).join("")}
    </div>
  `;
}

function renderBestiariTags(entry, limit = 8) {
  const tags = getEntryTags(entry, limit);
  if (!tags.length) return "";
  return `<div class="bestiari-ref-tags">${tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join("")}</div>`;
}

function renderEntryImage(entry) {
  const imageUrl = getEntryPrimaryImage(entry);
  const icon = getCategoryIcon(entry?.category);
  if (!imageUrl && entry.spell_data) return spellMark(entry.spell_data);
  if (!imageUrl && entry.category === "items") return `<div class="item-symbol-large" style="--tone:${ITEM_TONES.get(entry.item_data?.rarity) || "#ccb88b"}">${itemSymbol(entry)}</div>`;
  if (imageUrl) {
    return `
      <div class="bestiari-ref-portrait bestiari-ref-portrait-image">
        <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(entry.title || "codex image")}">
        <span class="bestiari-ref-portrait-badge">${escapeHtml(icon)}</span>
      </div>
    `;
  }
  return `
    <div class="bestiari-ref-portrait bestiari-ref-portrait-fallback">
      <span class="bestiari-ref-portrait-rune">${escapeHtml(icon)}</span>
      <span class="bestiari-ref-portrait-label">${escapeHtml(BESTIARI_CATEGORY_LABELS[entry?.category] || "Codex")}</span>
    </div>
  `;
}

function renderSideLootPanel(entry) {
  const loot = Array.isArray(entry?.loot) ? entry.loot : [];
  const rewards = Array.isArray(entry?.rewards) ? entry.rewards : [];
  const combined = [...loot, ...rewards].slice(0, 6);
  if (!combined.length) return "";
  return `
    <section class="bestiari-ref-rail-card">
      <div class="bestiari-ref-rail-title">Добыча / свойства</div>
      <div class="bestiari-ref-loot-grid">
        ${(combined.length ? combined : ["Нет данных"])
          .map((item) => `<span>${escapeHtml(typeof item === "string" ? item : item?.name || item?.title || "Трофей")}</span>`)
          .join("")}
      </div>
    </section>
  `;
}

function renderSideSourcesPanel(entry) {
  const isDeity = Boolean(entry?.deity_data);
  const sourceUrl = getDeitySourceLink(entry);
  const itemSource = { dndsu_magic_items: "D&D.su", dndsu_phb: "Книга игрока" }[entry?.item_data?.source_family];
  const sourceLabel = itemSource ? [itemSource, entry.item_data.source_code].filter(value => value && value !== "source").join(" · ") : entry?.source;
  const sources = [sourceLabel, ...(Array.isArray(entry?.sources) ? entry.sources : [])]
    .filter(Boolean)
    .map((source) => String(source || "").trim())
    .filter((source) => source && !/^https?:\/\//i.test(source));
  const labels = [...new Set(sources)];
  if (!labels.length && !sourceUrl) return "";
  return `<footer class="guide-source">
    ${labels.length ? `<span>${escapeHtml(labels.join(" · "))}</span>` : ""}
    ${sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noreferrer">Открыть источник ↗</a>` : ""}
  </footer>`;
}

function renderCategoryButtons(entries) {
  const stats = countByCategory(entries);
  const categoryOrder = ["monsters", "gods", "events", "items", "spells", "feats", "locations", "lore", "mechanics", "classes", "races", "backgrounds", "factions", "conditions"];
  const options = [];
  const buttons = ["all", ...categoryOrder].map((key) => {
    const all = key === "all";
    const label = all ? "Все" : BESTIARI_CATEGORY_LABELS[key];
    if (!label) return "";
    const active = BESTIARI_STATE.category === key;
    const loading = !all && isBestiariSeedCategoryLoading(key);
    const loaded = isBestiariSeedCategoryLoaded(key);
    const count = all ? entries.length : stats[key] || 0;
    const badge = loaded ? String(count) : loading ? "…" : count ? `${count}+` : "—";
    options.push(`<option value="${key}" ${active ? "selected" : ""}>${escapeHtml(label)} · ${badge}</option>`);
    return `<button class="bestiari-ref-category ${active ? "active" : ""} ${loading ? "is-loading" : ""} ${loaded ? "is-loaded" : "is-lazy"}"
        type="button" data-bestiari-category="${key}" aria-pressed="${active}"
        title="${loading ? "Раздел загружается" : loaded ? "Раздел загружен" : "Количество по загруженным записям"}">
      <span aria-hidden="true">${escapeHtml(getCategoryIcon(key))}</span>
      <strong>${escapeHtml(label)}</strong><em>${badge}</em>
    </button>`;
  });
  return `<select id="bestiariCategoryPicker" aria-label="Раздел энциклопедии">${options.join("")}</select>${buttons.join("")}`;
}


function renderEditorPanel() {
  if (!BESTIARI_STATE.editorOpen || !BESTIARI_STATE.draft) return "";
  const d = BESTIARI_STATE.draft;

  return renderBestiariDrawer(
    BESTIARI_STATE.editorMode === "edit" ? "Редактор записи" : "Новая запись",
    `
      <input id="bestiariDraftId" type="hidden" value="${escapeHtml(d.id)}">

      <div class="bestiari-ref-editor-grid">
        <div class="filter-group">
          <label>Категория</label>
          <select id="bestiariDraftCategory">
            ${Object.entries(BESTIARI_CATEGORY_LABELS)
              .filter(([key]) => key !== "all")
              .map(([key, label]) => `<option value="${escapeHtml(key)}" ${d.category === key ? "selected" : ""}>${escapeHtml(label)}</option>`)
              .join("")}
          </select>
        </div>
        <div class="filter-group bestiari-ref-editor-wide">
          <label>Название</label>
          <input id="bestiariDraftTitle" type="text" value="${escapeHtml(d.title)}">
        </div>
        <div class="filter-group">
          <label>Источник</label>
          <input id="bestiariDraftSource" type="text" value="${escapeHtml(d.source)}">
        </div>
        <div class="filter-group bestiari-ref-editor-wide">
          <label>Подзаголовок</label>
          <input id="bestiariDraftSubtitle" type="text" value="${escapeHtml(d.subtitle)}">
        </div>
        <div class="filter-group">
          <label>Теги</label>
          <input id="bestiariDraftTags" type="text" value="${escapeHtml(d.tags)}" placeholder="монстр, огонь, магия">
        </div>
        <div class="filter-group">
          <label>Связанные ID</label>
          <input id="bestiariDraftRelated" type="text" value="${escapeHtml(d.related)}" placeholder="spell-fireball, class-wizard">
        </div>
        <div class="filter-group bestiari-ref-editor-full">
          <label>Краткая сводка</label>
          <textarea id="bestiariDraftSummary" rows="3">${escapeHtml(d.summary)}</textarea>
        </div>
        <div class="filter-group">
          <label>Основное описание</label>
          <textarea id="bestiariDraftBody" rows="6">${escapeHtml(d.body)}</textarea>
        </div>
        <div class="filter-group">
          <label>Полное описание</label>
          <textarea id="bestiariDraftFullDescription" rows="6">${escapeHtml(d.full_description)}</textarea>
        </div>
        <div class="filter-group">
          <label>Статблок (key: value)</label>
          <textarea id="bestiariDraftStatblock" rows="8" placeholder="ac: 15&#10;hp: 120 (16к10+32)&#10;speed: 30 фт&#10;str: 18">${escapeHtml(d.statblock_text)}</textarea>
        </div>
        <div class="filter-group">
          <label>Доп. механики / JSON</label>
          <textarea id="bestiariDraftMechanics" rows="8" placeholder='{"short_rules":["..."],"examples":["..."]}'>${escapeHtml(d.mechanics_text)}</textarea>
        </div>
      </div>

      <div class="bestiari-ref-editor-footer">
        <label class="inline-checkbox"><input id="bestiariDraftPlayerVisible" type="checkbox" ${d.player_visible ? "checked" : ""}> Видно игроку</label>
        <label class="inline-checkbox"><input id="bestiariDraftGmOnly" type="checkbox" ${d.gm_only ? "checked" : ""}> GM-only</label>
        <span class="bestiari-ref-editor-spacer"></span>
        <button class="btn btn-success" type="button" id="bestiariSaveDraftBtn">Сохранить</button>
        <button class="btn" type="button" id="bestiariCancelDraftBtn">Отмена</button>
      </div>
    `,
    { open: true, icon: "✎", className: "bestiari-ref-editor-drawer", meta: BESTIARI_STATE.editorMode === "edit" ? "правка" : "создание" }
  );
}


function renderImportPanel() {
  if (!BESTIARI_STATE.importOpen) return "";
  return renderBestiariDrawer(
    "Импорт базы знаний",
    `
      <div class="filter-group">
        <label>Вставь JSON</label>
        <textarea id="bestiariImportTextarea" rows="10" placeholder="{&quot;entries&quot;:[...]}"></textarea>
      </div>
      <div class="modal-actions bestiari-ref-import-actions">
        <button class="btn btn-success" type="button" id="bestiariApplyImportBtn">Применить JSON</button>
        <button class="btn" type="button" id="bestiariCloseImportBtn">Закрыть</button>
      </div>
    `,
    { open: true, icon: "⇩", className: "bestiari-ref-import-drawer", meta: "JSON" }
  );
}


function renderEntryList(entries, selected, start) {
  const category = BESTIARI_STATE.category || "all";
  const query = String(BESTIARI_STATE.query || "").trim();
  const categoryLoading = isBestiariSeedCategoryLoading(category);
  const categoryLoaded = isBestiariSeedCategoryLoaded(category);

  if (!entries.length) {
    if (category !== "all" && !categoryLoaded) {
      return `
        <div class="bestiari-ref-empty">
          <div class="bestiari-ref-empty-icon">◇</div>
          <strong>${categoryLoading ? "Загружаем раздел" : "Раздел ещё не загружен"}</strong>
          <span>${categoryLoading ? "Данные подтягиваются из JSON без перезагрузки страницы." : "Нажми кнопку ниже или просто подожди — раздел догрузится лениво."}</span>
          ${categoryLoading ? "" : `<button class="btn btn-primary" type="button" data-bestiari-load-category="${escapeHtml(category)}">Загрузить ${escapeHtml(BESTIARI_CATEGORY_LABELS[category] || "раздел")}</button>`}
        </div>
      `;
    }

    if (category === "all" && query.length >= 2 && !BESTIARI_STATE.allSeedCategoriesLoaded) {
      return `
        <div class="bestiari-ref-empty">
          <div class="bestiari-ref-empty-icon">⌕</div>
          <strong>${isBestiariSeedCategoryLoading("all") ? "Ищем по всем разделам" : "Поиск расширяется"}</strong>
          <span>Для глобального поиска справочник догружает тяжёлые разделы фоном.</span>
        </div>
      `;
    }

    return `
      <div class="bestiari-ref-empty">
        <div class="bestiari-ref-empty-icon">◇</div>
        <strong>Ничего не найдено</strong>
        <span>Попробуй другой запрос, категорию или импортируй записи.</span>
      </div>
    `;
  }

  const visibleRows = entries.slice(start, start + BESTIARI_PAGE_SIZE);
  if (BESTIARI_STATE.category === "events") {
    return `<div class="realm-timeline">${visibleRows.map(entry => {
      const event = historicalEvent(entry);
      return `<button type="button" class="bestiari-ref-row realm-event ${entry === selected ? "active" : ""}"
        aria-pressed="${entry === selected}" data-bestiari-entry="${escapeHtml(entry.id)}">
        <span>${escapeHtml(historyDate(event))}</span>
        <span><strong>${escapeHtml(entry.title)}</strong><small>${escapeHtml(event?.kind || entry.subtitle)}</small></span>
      </button>`;
    }).join("")}</div>`;
  }
  const monsters = BESTIARI_STATE.category === "monsters";
  const spells = BESTIARI_STATE.category === "spells";
  const gods = BESTIARI_STATE.category === "gods";
  const factions = BESTIARI_STATE.category === "factions";
  if (factions || gods || spells || monsters || BESTIARI_STATE.category === "items") {
    const list = factions ? BESTIARI_STATE.factionList : gods ? BESTIARI_STATE.godList : spells ? BESTIARI_STATE.spellList : monsters ? BESTIARI_STATE.monsterList : BESTIARI_STATE.itemList;
    return `<div class="catalog-tiles ${list ? "as-list" : ""}">${visibleRows.map(entry => {
      const rarity = entry.item_data?.rarity || "";
      const creature = monsterFields.monsterType[1](entry);
      const symbol = {"Гуманоид":"♟","Великан":"♜","Зверь":"♞","Конструкт":"⚙","Элементаль":"✧","Дракон":"♛","нежить":"☠"}[creature] || "◆";
      const image = getEntryPrimaryImage(entry);
      return `<button type="button" class="bestiari-ref-row catalog-tile ${selected === entry ? "active" : ""}"
        aria-pressed="${selected === entry}" data-bestiari-entry="${escapeHtml(entry.id)}"
        style="--tone:${ITEM_TONES.get(rarity) || "#ccb88b"}" title="${escapeHtml(entry.title)}">
        ${image ? `<img loading="lazy" src="${escapeHtml(image)}" alt="">` : gods || factions ? `<span class="god-initial" aria-hidden="true">${escapeHtml(entry.title.slice(0,1))}</span>` : spells ? spellMark(entry.spell_data) : monsters ? `<span class="monster-sigil" aria-hidden="true">${symbol}</span>` : itemSymbol(entry)}
        <strong lang="ru">${escapeHtml(entry.title)}</strong><small>${escapeHtml(factions ? entry.faction_data?.alignment_hint || entry.subtitle : gods ? entry.deity_data?.titles?.[0] || entry.deity_data?.portfolio?.slice(0,2).join(", ") || entry.subtitle : spells ? [spellLevel(entry.spell_data?.level),entry.spell_data?.school].filter(Boolean).join(" · ") : monsters ? [getEntryCrLabel(entry),creature].filter(Boolean).join(" · ") : rarity || itemGroup(entry))}</small>
      </button>`;
    }).join("")}</div>`;
  }

  return `
    <div class="bestiari-ref-list">
      ${visibleRows
        .map((entry) => {
          const active = entry.id === selected?.id ? "active" : "";
          const icon = getCategoryIcon(entry.category);
          const summary = BESTIARI_STATE.query ? truncateText(entry.summary || entry.body?.[0] || "", 80) : "";
          if (BESTIARI_STATE.category === "all") {
            const label = BESTIARI_CATEGORY_LABELS[entry.category] || entry.category;
            return `<button class="bestiari-ref-row catalog-mixed-row ${active}" type="button" data-bestiari-entry="${escapeHtml(entry.id)}" aria-pressed="${!!active}">
              <span class="bestiari-ref-row-icon" aria-hidden="true">${escapeHtml(icon)}</span>
              <span class="bestiari-ref-row-copy"><span class="bestiari-ref-row-title">${escapeHtml(entry.title)}</span>
              <span class="bestiari-ref-row-subtitle">${escapeHtml(label)}</span></span>
            </button>`;
          }
          if (entry.class_data) {
            const data = entry.class_data;
            const die = data.hit_die?.match?.(/^\d*[кd]\d+/i)?.[0];
            const count = data.subclasses_round1?.length || data.subclasses?.length;
            return `<button type="button" class="bestiari-ref-row class-choice ${active}" data-bestiari-entry="${escapeHtml(entry.id)}">
              <span class="class-die" title="Кость хитов">${escapeHtml(die || icon)}</span>
              <span class="bestiari-ref-row-copy"><span class="bestiari-ref-row-title">${escapeHtml(entry.title)}</span>
                <span class="bestiari-ref-row-subtitle">${count ? "Подклассов: "+Number(count) : entry.class_data.source_path ? escapeHtml(entry.subtitle) : "Без списка подклассов"}</span>
              </span></button>`;
          }
          const rowHint = entry.location_data ? [entry.location_data.location_type,entry.location_data.region].filter(Boolean).join(" · ") : entry.condition_data ? conditionTopics(entry).join(" · ") || entry.condition_data.en_name : entry.mechanic_data ? ruleGroupLabel(entry) : entry.feat_data ? featTopics(entry).slice(0,2).join(" · ") || entry.feat_data.source_code : entry.background_data && backgroundField(entry.background_data.fields || {}, "skill_proficiencies");
          const cr = getEntryCrLabel(entry);
          return `
            <button
              class="bestiari-ref-row ${active}"
              type="button"
              data-bestiari-entry="${escapeHtml(entry.id)}"
            >
              <span class="bestiari-ref-row-icon">${escapeHtml(icon)}</span>
              <span class="bestiari-ref-row-copy">
                <span class="bestiari-ref-row-title">${escapeHtml(entry.title)}</span>
                <span class="bestiari-ref-row-subtitle">${escapeHtml(entry.lore_data || rowHint ? "" : cr && cr !== "—" ? cr + " • " : "")}${escapeHtml(rowHint || (entry.lore_data ? (BESTIARI_STATE.loreTopic ? entry.lore_data.en_name : loreTopic(entry)) || "" : getEntryTypeLabel(entry)))}</span>
                ${summary ? `<span class="bestiari-ref-row-summary">${escapeHtml(summary)}</span>` : ""}
              </span>
            </button>
          `;
        })
        .join("")}
    </div>
  `;
}


function renderInfoPanels(entry) {
  const panels = Array.isArray(entry.info_panels) ? entry.info_panels : [];
  const extraPanels = [];

  if (entry.race_data) {
    const core = entry.race_data.lss_ready || {};
    const sizes = { tiny: "Крошечный", small: "Маленький", medium: "Средний", large: "Большой", huge: "Огромный", gargantuan: "Громадный" };
    const feet = value => Number.isFinite(value) ? `${value} фут.` : "";
    for (const [key, label, fallback] of [
      ["size", "Размер", sizes[core.size?.size]],
      ["speed", "Скорость", feet(core.speed?.walk_ft)],
      ["darkvision", "Тёмное зрение", feet(core.darkvision?.range_ft)],
      ["ability_score_increase", "Характеристики", core.ability_score_increase?.raw],
      ["languages", "Языки", core.languages?.raw],
    ]) {
      const field = core[key];
      extraPanels.push({ label, value: field?.display || field?.text || fallback });
    }
  }
  if (entry.class_data) {
    extraPanels.push(
      { label: "EN", value: entry.class_data.en_name },
      { label: "Источник", value: (entry.class_data.source_tags || []).join(", ") || entry.source },
      { label: "Подклассов", value: String(entry.class_data.subclasses_round1?.length || "—") },
      { label: "Кость хитов", value: entry.class_data.hit_die || "—" },
      { label: "Осн. хар-ка", value: entry.class_data.primary_ability || "—" },
      { label: "Спасброски", value: (entry.class_data.saves || []).join(", ") || "—" },
      { label: "Ключевые черты", value: (entry.class_data.core_features || []).slice(0, 2).join(", ") || "—" }
    );
  }
  const seen = new Set();
  const displayPanels = entry.race_data
    ? [...extraPanels, ...panels.filter(item => item && !["Статус", "Секций", "Особенностей", "Вариантов", "Таблиц"].includes(item.label) && item.value !== entry.title && item.value !== entry.subtitle)]
    : [...panels, ...extraPanels].filter(item => {
      const sb = entry.statblock;
      if (!sb || !item) return true;
      const shown = { "КД": sb.ac, "Хиты": sb.hp, "Скорость": sb.speed, "Опасность": sb.cr,
        "Размер/тип": sb.size_type_raw, "Языки": sb.languages?.length, "Чувства": sb.senses?.length };
      return !shown[item.label];
    });
  const merged = displayPanels.filter(item => {
    const value = String(item?.value ?? "").trim();
    if (!value || value === "—") return false;
    const key = JSON.stringify([item.label, value]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return renderBestiariInfoGrid(entry.class_data || entry.race_data ? merged : merged.slice(0, 8));
}


function renderAbilities(statblock) {
  if (!statblock?.abilities) return "";
  const labels = [
    ["str", "СИЛ"],
    ["dex", "ЛОВ"],
    ["con", "ТЕЛ"],
    ["int", "ИНТ"],
    ["wis", "МДР"],
    ["cha", "ХАР"],
  ];
  return `
    <div class="bestiari-ref-ability-grid">
      ${labels.map(([key, label]) => {
        const rawScore = statblock.abilities[key] ?? 10;
        const score = rawScore && typeof rawScore === "object" ? rawScore.score ?? rawScore.value ?? 10 : rawScore;
        const mod = rawScore && typeof rawScore === "object" && rawScore.modifier !== undefined
          ? (Number(rawScore.modifier) >= 0 ? `+${Number(rawScore.modifier)}` : String(rawScore.modifier))
          : getAbilityMod(score);
        return `
          <div>
            <span>${ruleLabel(label, escapeHtml, key)}</span>
            <strong>${escapeHtml(String(score))}</strong>
            <small>${escapeHtml(mod)}</small>
          </div>
        `;
      }).join("")}
    </div>
  `;
}


function renderNamedList(title, items, open = false, renderText = escapeHtml) {
  if (!items || !items.length) return "";
  return renderBestiariDrawer(
    title,
    `<div class="bestiari-ref-named-list">
      ${items.map((item) => {
        if (typeof item === "string") {
          return `<div><span>•</span><p>${renderText(item)}</p></div>`;
        }
        return `
          <div>
            <span>✦</span>
            <p><strong>${escapeHtml(item.name || "Элемент")}</strong>${item.text ? `<br>${escapeHtml(item.text)}` : ""}</p>
          </div>
        `;
      }).join("")}
    </div>`,
    { icon: "☰", meta: String(items.length), open }
  );
}


function renderStatblock(entry) {
  if (entry?.deity_data) return "";
  const sb = entry.statblock;
  if (!sb) return "";
  const baseMeta = [
    sb.size_type_raw || (!entry.subtitle ? [sb.size, sb.type, sb.alignment].filter(Boolean).join(", ") : ""),
    sb.senses?.length ? `Чувства: ${sb.senses.join(", ")}` : "",
    sb.languages?.length ? `Языки: ${sb.languages.join(", ")}` : "",
  ].filter(Boolean);

  const coreGrid = renderBestiariInfoGrid([
    { label: "КД", value: sb.ac || "—" },
    { label: "Хиты", value: sb.hp || "—" },
    { label: "Скорость", value: sb.speed || "—" },
    { label: "Опасность", value: getEntryCrLabel(entry) },
    { label: "Бонус мастерства", value: sb.proficiency_bonus || "—" },
    { label: "Опыт", value: sb.xp || "—" },
    ...(sb.initiative ? [{ label: "Инициатива", value: sb.initiative }] : []),
  ], "bestiari-ref-monster-core-grid", escapeHtml, label => ruleLabel(label, escapeHtml));

  const groups = [
    ["Действия", [["Действия", sb.actions], ["Бонусные действия", sb.bonus_actions],
      ["Реакции", sb.reactions], ["Легендарные действия", sb.legendary_actions], ["Мифические действия", sb.mythic_actions]]],
    ["Защита", [["Сопротивления", sb.resistances], ["Иммунитеты к урону", sb.immunities],
      ["Уязвимости", sb.vulnerabilities], ["Иммунитеты к состояниям", sb.conditions_immunity], ["Спасброски", sb.saves]]],
    ["Особенности", [["Особенности", sb.traits], ["Навыки", sb.skills]]],
    ["Логово", [["Действия логова", sb.lair_actions], ["Эффекты логова", sb.lair_effects],
      ["Региональные эффекты", sb.regional_effects]]]
  ].filter(([,sections]) => sections.some(([,items]) => items?.length));
  return `<section class="bestiari-ref-statblock-drawer" aria-label="Боевые параметры">
    ${coreGrid}
    ${renderAbilities(sb)}
    ${groups.length > 1 ? `<div class="monster-switch" role="group" aria-label="Разделы существа">
      ${groups.map(([label],i) => `<button type="button" data-stat-group="${i}" aria-pressed="${!i}">${label}</button>`).join("")}
    </div>` : ""}
    ${groups.map(([,sections],i) => `<div class="monster-panel" ${i ? "hidden" : ""}>
      ${sections.map(([title, items]) => renderNamedList(title, items, true, title === "Навыки" ? text => skillText(text, escapeHtml) : escapeHtml)).join("")}
    </div>`).join("")}
    ${baseMeta.length ? `<div class="bestiari-ref-meta-line">${baseMeta.map(item => `<span>${escapeHtml(item)}</span>`).join("")}</div>` : ""}
  </section>`;

}


function renderMechanics(entry) {
  if (!entry.mechanics) return "";
  const shortRules = Array.isArray(entry.mechanics.short_rules) ? entry.mechanics.short_rules : [];
  const examples = Array.isArray(entry.mechanics.examples) ? entry.mechanics.examples : [];
  const content = `
    ${shortRules.length ? `<div class="bestiari-ref-named-list">${shortRules.map((item) => `<div><span>•</span><p>${escapeHtml(item)}</p></div>`).join("")}</div>` : ""}
    ${examples.length ? renderBestiariDrawer("Примеры", `<div class="bestiari-ref-named-list">${examples.map((item) => `<div><span>◇</span><p>${escapeHtml(item)}</p></div>`).join("")}</div>`, { icon: "◇", meta: String(examples.length) }) : ""}
  `;
  return renderBestiariDrawer("Механика", content, { open: false, icon: "⚙", meta: String(shortRules.length || 0) });
}


function renderFullDescription(entry) {
  const mainBody = Array.isArray(entry.body) ? entry.body.filter(Boolean) : [];
  const fullBody = Array.isArray(entry.full_description) ? entry.full_description.filter(Boolean) : [];
  const paragraphs = [...mainBody, ...fullBody].filter(text => String(text).trim() && text !== entry.summary);
  if (!paragraphs.length) return "";
  const hasLong = paragraphs.length > 1;
  const expanded = BESTIARI_STATE.showFullDescription;
  const textToRender = expanded ? paragraphs : paragraphs.slice(0, 1);
  const textHtml = `<div class="bestiari-ref-description-flow">${textToRender
    .map(paragraph => `<p>${escapeHtml(paragraph)}</p>`).join("")}</div>`;

  const action = hasLong
    ? `<div class="bestiari-ref-inline-actions"><button class="btn" type="button" id="bestiariToggleDescriptionBtn">${expanded ? "Свернуть описание" : "Полное описание"}</button></div>`
    : "";

  return renderBestiariDrawer("Описание", `${textHtml}${action}`, {
    open: true,
    icon: "✥",
    meta: hasLong ? "есть полный текст" : "кратко",
    className: ""
  });
}

function getSpellComponentsText(data = {}) {
  const explicit = String(data.components_display || data.componentsDisplay || "").trim();
  if (explicit && !/^\[object object\]$/i.test(explicit)) return explicit;

  const components = data.components;
  if (!components) return "—";
  if (typeof components === "string") {
    const text = components.trim();
    return text && !/^\[object object\]$/i.test(text) ? text : "—";
  }
  if (typeof components === "object") {
    const flags = [];
    if (components.v) flags.push("В");
    if (components.s) flags.push("С");
    if (components.m) flags.push("М");
    let text = String(components.display || components.raw || flags.join(", ") || "").trim();
    const material = String(components.material || components.reagents || data.reagents || "").trim();
    if (material && text && !text.includes(material)) text += ` (${material})`;
    if (!text && material) text = `М (${material})`;
    return text || "—";
  }
  return String(components || "—");
}

function getSpellHigherLevelLines(data = {}) {
  const raw = data.higher_levels || data.higherLevels || data.upcast || [];
  const lines = Array.isArray(raw) ? raw : String(raw || "").split(/\n{2,}|\r?\n/);
  return lines
    .map((item) => String(item || "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .filter((line) => !/^на больших уровнях\.?$/i.test(line) && !/^на более высоких уровнях\.?$/i.test(line));
}

function renderTagGroup(values = [], className = "", renderTag = escapeHtml) {
  const list = Array.isArray(values) ? values : splitCsv(values);
  const cleaned = list.map((item) => String(item || "").trim()).filter(Boolean);
  if (!cleaned.length) return "";
  return `<div class="bestiari-ref-tags ${className}">${cleaned.map((item) => `<span>${renderTag(item)}</span>`).join("")}</div>`;
}

function spellLevel(level) {
  if (String(level) === "0") return "Заговор";
  return /^\d+$/.test(String(level)) ? `${level} круг` : level;
}

const SPELL_LABELS = {
  str: "Сила", dex: "Ловкость", con: "Телосложение", int: "Интеллект", wis: "Мудрость", cha: "Харизма",
  fire: "Огонь", cold: "Холод", acid: "Кислота", lightning: "Электричество", thunder: "Звук",
  necrotic: "Некротический", psychic: "Психический", force: "Силовое поле", radiant: "Излучение",
  poison: "Яд", slashing: "Рубящий", piercing: "Колющий", bludgeoning: "Дробящий",
};

function spellTerms(...sources) {
  const values = sources.map(normalizeTextBlock).find(list => list.length) || [];
  return values.map(value => SPELL_LABELS[value] || value).join(", ");
}

const FEAT_TOPICS = {
  abilities: "Характеристики", combat: "Бой", defense: "Защита", movement: "Перемещение",
  spellcasting: "Заклинания", skills: "Навыки", initiative: "Инициатива", surprise: "Внезапность",
  visibility: "Видимость", social: "Общение", language: "Языки", tools: "Инструменты",
  race_specific: "Расовая черта",
};

function featRequirements(entry) {
  return [...new Set([entry.feat_data?.requirements, entry.mechanics?.requirements].flatMap(v => normalizeTextBlock(v)))];
}
function featTopics(entry) {
  return [...new Set([entry.feat_data?.affects_round1, entry.mechanics?.affects].flatMap(v => normalizeTextBlock(v)).map(key => FEAT_TOPICS[key] || key))];
}
const featFields = {
  featTopic: ["Эффект", featTopics],
  featSource: ["Источник", e => e.feat_data?.source || e.feat_data?.source_code],
  featRequirement: ["Требования", e => featRequirements(e).length ? "Указаны" : "Не указаны"],
};
const ruleGroups = {
  core_rolls:"Броски и проверки", character_math:"Броски и проверки",
  core_combat:"Бой", combat_flow:"Бой", combat_special_attacks:"Бой", combat_modifiers:"Бой",
  actions:"Действия и реакции", action_economy:"Действия и реакции", combat_reactions:"Действия и реакции",
  movement:"Передвижение", spellcasting:"Магия", damage:"Урон и лечение",
  rest_resources:"Отдых и ресурсы", meta_resources:"Отдых и ресурсы",
  inventory:"Инвентарь", hazards:"Опасности", exploration_social:"Исследование и общение",
};
const ruleGroupLabel = e => ruleGroups[e.mechanic_data?.group] || "Прочее";
const ruleFields = {ruleGroup:["Все разделы", ruleGroupLabel]};
const conditionGroups = {
  "Атаки": ["offense_down","offense_up","offense_down_vs_source","hostile_to_source_blocked"],
  "Проверки": ["checks_down","stealth_up","social_influence_up"],
  "Движение": ["speed_zero","movement_blocked","movement_restricted","falls_prone","movement_toward_source_blocked"],
  "Восприятие": ["vision_blocked","hearing_blocked","awareness_blocked"],
  "Действия и реакции": ["actions_blocked","reactions_blocked"],
  "Спасброски": ["auto_fail_str_dex_saves","dex_saves_down"],
  "Защита": ["defense_down","resistance_all","ranged_harder_to_hit","hard_to_target","melee_vulnerable","melee_crit_vulnerability"],
  "Накопление": ["stacking"],
};
function conditionTopics(entry) {
  const flags = entry.condition_data?.lss_flags || {};
  return Object.keys(conditionGroups).filter(topic => conditionGroups[topic].some(flag => flags[flag]));
}
const conditionFields = {conditionTopic:["На что влияет", conditionTopics]};
function placeWorldName(setting) {
  return ({"Forgotten Realms":"Забытые Королевства", Ravenloft:"Равенлофт", Planar:"Планы бытия"})[setting] || setting;
}
const placeFields = {
  placeWorld: ["Мир", e => placeWorldName(e.location_data?.setting)],
  placeRegion: ["Регион", e => e.location_data?.region],
  placeType: ["Тип места", e => e.location_data?.location_type],
};
function renderPlaceFilters() {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === "locations" && canViewCodexEntry(e));
  return `<div class="deity-filters feat-filters">${renderFieldOptions(entries,placeFields)}
    <button type="button" id="placeReset">Сбросить</button></div>`;
}
function renderRuleFilters(category) {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === category && canViewCodexEntry(e));
  const conditions = category === "conditions";
  return `<div class="deity-filters rule-filters">${renderFieldOptions(entries,conditions ? conditionFields : ruleFields)}
    <button type="button" id="${conditions ? "condition" : "rule"}Reset">Сбросить</button></div>`;
}
function renderFeatFilters() {
  const entries = BESTIARI_STATE.entries.filter(e => e.category === "feats" && canViewCodexEntry(e));
  return `<div class="deity-filters feat-filters">${renderFieldOptions(entries,featFields)}
    <button type="button" id="featReset">Сбросить</button></div>`;
}

function renderFeatSection(entry) {
  const data = entry.feat_data;
  const rules = entry.mechanics || {};
  const unique = (...values) => [...new Set(values.flatMap(value => normalizeTextBlock(value)))];
  const requirements = featRequirements(entry);
  const benefits = unique(rules.short_rules);
  const topics = featTopics(entry);
  const shown = new Set([...requirements, ...benefits]);
  for (const [label, lines] of [["Требования", requirements], ["Эффекты", benefits]]) {
    for (const separator of [" ", ", ", "; "]) shown.add(`${label}: ${lines.join(separator)}`);
  }
  let intro = entry.summary && !shown.has(entry.summary) ? entry.summary : "";
  shown.add(intro);
  const more = unique(entry.body, entry.full_description).filter(line => !shown.has(line));
  const panels = (entry.info_panels || []).filter(panel => panel?.value && panel.value !== "—" &&
    !(panel.label === "Требования" && requirements.length) && !(panel.label === "Влияет" && topics.length));
  // Some imports split a quoted prerequisite across three display fields.
  const closing = benefits[0]?.match(/^([^«»]{0,60})»\s*/);
  if (requirements.length === 1 && requirements[0].endsWith("«") && intro && closing) {
    requirements[0] += intro + (closing[1].trim() ? " " + closing[1].trim() : "") + "»";
    intro = benefits.shift().slice(closing[0].length);
  }
  const paragraphs = lines => lines.map(line => `<p>${escapeHtml(line)}</p>`).join("");
  return `<section class="feat-sheet">
    ${requirements.length ? `<div class="feat-requirements"><strong>Требования</strong>${paragraphs(requirements)}</div>` : ""}
    ${intro ? `<p>${escapeHtml(intro)}</p>` : ""}
    ${benefits.length ? `<ul>${benefits.map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}
    ${renderTagGroup(topics)}
    ${renderBestiariDrawer("Дополнительное описание", paragraphs(more))}
    ${renderNamedList("Примеры", rules.examples)}
    ${renderBestiariDrawer("Сведения о черте", renderBestiariInfoGrid(panels))}
  </section>`;
}

function renderSpellSection(entry) {
  const data = entry.spell_data;
  const rules = entry.mechanics || {};
  const higher = [...new Set([...getSpellHigherLevelLines(data), ...getSpellHigherLevelLines(rules)])];
  const paragraphs = [...new Set([entry.summary, ...entry.body, ...entry.full_description, ...normalizeTextBlock(rules.short_rules)])]
    .filter(text => text && !higher.includes(text));
  const fields = new Map([
    ["Круг", spellLevel(data.level)], ["Школа", data.school], ["Время", data.casting_time],
    ["Дистанция", data.range], ["Длительность", data.duration], ["Компоненты", getSpellComponentsText(data)],
    ["Спасбросок", spellTerms(data.save, data.saving_throws_round1, rules.saving_throws)],
    ["Урон", spellTerms(data.damage, confirmedDamageTypes(data.damage_types_round1?.length ? data.damage_types_round1 : rules.damage_types, paragraphs))],
  ]);
  if (data.concentration && !/концентрац/i.test(data.duration || "")) fields.set("Концентрация", "Да");
  if (data.ritual) fields.set("Ритуал", "Да");
  const extra = [];
  for (const panel of entry.info_panels || []) {
    if (!panel?.value || panel.value === "—") continue;
    const label = ({ "Уровень": "Круг", "К": "Концентрация" })[panel.label] || panel.label;
    if (label === "Концентрация" && /концентрац/i.test(data.duration || "")) continue;
    if (label === "Классы" && data.classes?.length) continue;
    if (fields.has(label)) {
      if (!fields.get(label) || fields.get(label) === "—") fields.set(label, panel.value);
    } else extra.push(panel);
  }
  const components = fields.get("Компоненты");
  fields.delete("Компоненты");
  if (entry.subtitle) {
    if (data.level != null) fields.delete("Круг");
    if (data.school) fields.delete("Школа");
    if (data.concentration) fields.delete("Концентрация");
    if (data.ritual) fields.delete("Ритуал");
  }
  const tiles = [...fields].filter(([, value]) => value && value !== "—").map(([label, value]) => ({label: label === "Урон" && !data.damage ? "Типы урона в тексте" : label, value}));
  const classes = renderTagGroup(data.classes?.length ? data.classes : rules.classes, "bestiari-ref-spell-class-tags", name => ruleLabel(name, escapeHtml));
  const subclasses = renderTagGroup(data.subclasses, "bestiari-ref-spell-subclass-tags");
  const flow = lines => lines.map(text => `<p>${ruleText(text, escapeHtml)}</p>`).join("");
  return `<section class="spell-sheet">
    ${renderBestiariInfoGrid(tiles, "spell-facts", value => ruleText(value, escapeHtml))}
    ${components && components !== "—" ? `<div class="spell-material"><strong>Компоненты</strong> ${escapeHtml(components)}</div>` : ""}
    ${paragraphs.length ? `<div class="spell-effect"><strong>Эффект</strong>${flow(paragraphs)}</div>` : ""}
    ${higher.length ? `<div class="spell-scaling"><strong>На более высоких уровнях</strong>${flow(higher)}</div>` : ""}
    ${classes ? renderBestiariDrawer("Классы", classes) : ""}
    ${subclasses ? renderBestiariDrawer("Подклассы", subclasses) : ""}
    ${renderNamedList("Примеры", rules.examples)}
    ${extra.length ? renderBestiariDrawer("Сведения о заклинании", renderBestiariInfoGrid(extra)) : ""}
  </section>`;
}

function renderItemSection(entry) {
  const data = entry.item_data;
  if (!data) return "";

  const formatItemValue = (value) => {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((item) => formatItemValue(item)).filter(Boolean).join(", ");
    if (typeof value === "object") {
      if (value.raw) return String(value.raw);
      if (value.label) return String(value.label);
      if (value.text) return String(value.text);
      if (value.name) return String(value.name);
      if (value.average_gp) return `${value.average_gp} зм`;
      if (value.value_gp) return `${value.value_gp} зм`;
      if (value.range_min_gp || value.range_max_gp) {
        const left = value.range_min_gp || "?";
        const right = value.range_max_gp || "?";
        return `${left}–${right} зм`;
      }
    }
    return "";
  };

  const armor = data.armor || {};
  const slot = formatItemValue(data.slot || data.equipment_slot);
  const slotNames = {
    body: "Тело", body_clothing: "Одежда", ring: "Кольцо", neck: "Шея",
    main_hand: "Основная рука", off_hand: "Вторая рука", ranged_weapon: "Дальний бой",
  };
  const attunement = data.attunement ?? data.requires_attunement;
  const required = attunement?.required ?? attunement;
  const price = data.price_raw || formatItemPrice(data) || formatItemValue(data.price ?? data.cost);
  const weight = data.weight_raw || formatItemWeight(data) || formatItemValue(data.weight);
  const facts = [
    { label: "Редкость", value: formatItemValue(data.rarity || data.rarity_visual || data.rarity_raw) },
    { label: "Тип", value: formatItemValue(data.ui_category || data.type || data.item_type || data.category) },
    { label: "КД", value: armor.armor_class_text || armor.armor_class },
    { label: "Бонус КД", value: armor.ac_bonus > 0 ? "+" + armor.ac_bonus : armor.ac_bonus },
    { label: "Требование", value: armor.strength_required },
    { label: "Скрытность", value: armor.stealth_disadvantage ? "Помеха" : "" },
    { label: "Слот", value: slotNames[slot] || slot },
    { label: "Настройка", value: attunement?.source_text || attunement?.raw ||
      (typeof required === "boolean" ? (required ? "Да" : "Нет") : formatItemValue(attunement)) },
    { label: "Вес", value: weight },
    { label: "Стоимость", value: price },
  ].filter(item => item.value != null && item.value !== "" && item.value !== "—");
  const extra = (entry.info_panels || []).filter(panel => panel?.value && !facts.some(item =>
    item.label === panel.label && String(item.value) === String(panel.value)));
  const properties = (Array.isArray(data.properties) ? data.properties : []).filter(item =>
    item && item !== `Цена источника: ${price}` && item !== `Настройка: ${data.attunement}`);
  const meta = [data.ui_category, data.display_group, price, weight].filter(Boolean).join(" • ");
  const paragraphs = [];
  // Join inline links and punctuation before deduplication: repeated punctuation is meaningful.
  for (const parts of [[entry.summary], entry.body, entry.full_description]) {
    const lines = [];
    let afterHeading = false;
    for (const value of parts) {
      const text = String(value || "").trim();
      if (!text || text === meta || text === entry.subtitle) continue;
      const previous = lines.at(-1);
      const tight = /^[.,;:!?%)»]/.test(text) || /[(«]$/.test(previous || "");
      const continues = previous && !/[.!?:;…]$/.test(previous) && /^[а-яёa-z(]/.test(text);
      if (previous && (tight || continues || afterHeading)) {
        lines[lines.length - 1] += (tight ? "" : " ") + text;
      } else {
        lines.push(text);
      }
      afterHeading = text === "." && previous && previous.length < 60;
    }
    for (const line of lines) {
      if (!paragraphs.includes(line)) paragraphs.push(line);
    }
  }
  if (paragraphs.length > 1 && paragraphs[0] === entry.summary && paragraphs[1].startsWith(entry.summary)) paragraphs.shift();
  return `<section class="bestiari-ref-item-sheet">
    ${renderBestiariInfoGrid([...facts, ...extra], "bestiari-ref-item-info-grid")}
    ${paragraphs.length ? `<div class="bestiari-ref-description-flow">${paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join("")}</div>` : ""}
    ${renderNamedList("Свойства", properties.map(item => typeof item === "string" ? item : { name: item.name || item.title || item.label || "Свойство", text: item.text }))}
  </section>`;
}

function getClassArray(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== null && item !== undefined && item !== "");
  if (value && typeof value === "object") return Object.values(value).filter((item) => item !== null && item !== undefined && item !== "");
  return [];
}

function getClassText(value, fallback = "") {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value).replace(/\s+/g, " ").trim();
  }
  if (Array.isArray(value)) {
    return value.map((item) => getClassText(item)).filter(Boolean).join("; ");
  }
  if (typeof value === "object") {
    return getClassText(value.text || value.description || value.name || value.title || value.label || value.value, fallback);
  }
  return fallback;
}

function getClassStableKey(value, fallback = "class-section") {
  const raw = getClassText(value, fallback).toLowerCase();
  const key = raw
    .replace(/[^a-zа-яё0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return key || fallback;
}

function normalizeClassTable(table = {}, index = 0) {
  if (!table) return null;

  const source = Array.isArray(table) ? { rows: table } : table;
  const title = getClassText(
    source.title || source.name || source.caption || source.table_title || source.section_title,
    index === 0 ? "Таблица прогрессии" : `Таблица ${index + 1}`
  );
  const meta = getClassText(source.meta || source.note || source.source || source.subtitle || source.kind, "");

  let headers = getClassArray(source.headers || source.columns || source.header || source.thead);
  let rows = getClassArray(source.rows || source.body || source.data || source.tbody || source.values);

  if (!headers.length && rows.length && Array.isArray(rows[0])) {
    headers = rows[0];
    rows = rows.slice(1);
  }

  if (!headers.length && rows.length && rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])) {
    headers = Object.keys(rows[0]);
  }

  headers = headers.map((header, headerIndex) => {
    if (typeof header === "string" || typeof header === "number") return String(header).trim() || `Колонка ${headerIndex + 1}`;
    return getClassText(header.label || header.name || header.title || header.key, `Колонка ${headerIndex + 1}`);
  });

  const normalizedRows = rows
    .map((row) => {
      if (Array.isArray(row)) return row.map((cell) => getClassText(cell, "—"));
      if (row && typeof row === "object") {
        return headers.map((header) => {
          const direct = row[header];
          if (direct !== undefined) return getClassText(direct, "—");

          const lowerHeader = String(header || "").toLowerCase();
          const matchedKey = Object.keys(row).find((key) => String(key).toLowerCase() === lowerHeader);
          if (matchedKey) return getClassText(row[matchedKey], "—");

          return "—";
        });
      }
      return [getClassText(row, "—")];
    })
    .filter((row) => row.some((cell) => String(cell || "").trim()));

  if (!headers.length && normalizedRows.length) {
    const width = Math.max(...normalizedRows.map((row) => row.length));
    headers = Array.from({ length: width }, (_, i) => `Колонка ${i + 1}`);
  }

  if (!headers.length || !normalizedRows.length) return null;

  return { title, meta, headers, rows: normalizedRows };
}

function scoreMainClassProgressionTable(table = {}) {
  const headersText = getClassArray(table.headers).map((item) => getClassText(item)).join(" ").toLowerCase();
  const titleText = getClassText(table.title || "").toLowerCase();
  const metaText = getClassText(table.meta || "").toLowerCase();
  const firstHeader = getClassText(getClassArray(table.headers)[0] || "").toLowerCase();
  const rowCount = getClassArray(table.rows).length;

  let score = 0;
  if (/уров|level/.test(headersText)) score += 5;
  if (/бонус\s*мастер|proficiency/.test(headersText)) score += 5;
  if (/умени|features?/.test(headersText)) score += 4;
  if (/ячейк|заклинан|spell slots?|spells known|cantrips?/.test(headersText)) score += 2;
  if (rowCount >= 18 && rowCount <= 22) score += 5;
  if (/прогресс|progression/.test(titleText)) score += 3;
  if (/таблица\s+прогресс|class\s+table/.test(titleText)) score += 3;
  if (/progression_or_feature_table/.test(metaText)) score += 1;

  if (/^к\s?\d+|^d\s?\d+|^1к|^1d/.test(firstHeader)) score -= 8;
  if (/эффект|effect|амбици|эксцентрич|книга|стихия|создаваем|заклинани[ея]$/.test(headersText) && rowCount < 18) score -= 4;
  if (/таблица\s+\d+/.test(titleText) && !/прогресс/.test(titleText)) score -= 2;

  return score;
}

function splitClassProgressionTables(data = {}) {
  const tables = getClassArray(data.progression_tables_round1 || data.progression_tables || data.progression)
    .map((table, index) => {
      const normalized = normalizeClassTable(table, index);
      if (!normalized) return null;
      return {
        ...normalized,
        sourceIndex: index,
        key: getClassStableKey(`${normalized.title || "table"}-${index}`, `class-table-${index}`),
        score: scoreMainClassProgressionTable(normalized),
      };
    })
    .filter(Boolean);

  if (!tables.length) return { main: [], additional: [], all: [] };

  const mainCandidate = tables
    .slice()
    .sort((a, b) => b.score - a.score || a.sourceIndex - b.sourceIndex)[0];

  const hasReliableMain = mainCandidate && mainCandidate.score >= 8;
  const main = hasReliableMain ? [mainCandidate] : [tables[0]];
  const mainKeys = new Set(main.map((table) => table.key));
  const additional = tables.filter((table) => !mainKeys.has(table.key));

  return { main, additional, all: tables };
}

function renderClassTableCard(table, index = 0, options = {}) {
  const label = options.label || "таблица";
  const primaryClass = options.primary || index === 0 ? "is-primary" : "";
  const meta = [table.meta, options.note]
    .filter(value => value && !/^[a-z]+(?:_[a-z]+)+$/.test(value))
    .join(" · ");

  return `
    <article class="bestiari-ref-class-table-card ${primaryClass}" data-class-table-card="${escapeHtml(table.key || String(index))}">
      <div class="bestiari-ref-class-table-title">
        <div>
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(table.title || `Таблица ${index + 1}`)}</strong>
        </div>
        <div class="bestiari-ref-class-table-actions">
          ${meta ? `<small>${escapeHtml(meta)}</small>` : ""}
          <button class="bestiari-ref-class-table-fullscreen-btn" type="button" data-class-table-fullscreen="1" aria-label="Открыть таблицу во весь экран">⛶</button>
        </div>
      </div>
      <div class="bestiari-ref-class-table-scroll" tabindex="0" role="region" aria-label="${escapeHtml(table.title || label)}">
        <table class="bestiari-ref-class-table">
          <thead>
            <tr>${table.headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("")}</tr>
          </thead>
          <tbody>
            ${table.rows.map((row) => `
              <tr>
                ${table.headers.map((_, i) => `<td>${escapeHtml(row[i] ?? "—")}</td>`).join("")}
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </article>
  `;
}

function renderClassTableTabbedBlock(tables = [], options = {}) {
  const safeTables = getClassArray(tables);
  if (!safeTables.length) return "";
  if (safeTables.length === 1) {
    return `<div class="bestiari-ref-class-progression-stack">${renderClassTableCard(safeTables[0], 0, options)}</div>`;
  }

  const rootClass = options.rootClass || "bestiari-ref-class-table-tabs-block";
  const label = options.label || "таблица";

  return `
    <div class="${escapeHtml(rootClass)}" data-class-table-tabs-root="1">
      <div class="bestiari-ref-class-progression-tabs bestiari-ref-class-subclass-group-tabs">
        ${safeTables.map((table, index) => `
          <button class="${index === 0 ? "is-active" : ""}" type="button" data-class-table-tab="${escapeHtml(table.key)}">
            ${escapeHtml(table.title || `Таблица ${index + 1}`)} <span>${escapeHtml(String(index + 1))}</span>
          </button>
        `).join("")}
      </div>
      <div class="bestiari-ref-class-progression-stack" data-class-table-panels="1">
        ${safeTables.map((table, index) => `
          <section class="bestiari-ref-class-table-panel ${index === 0 ? "is-active" : ""}" data-class-table-panel="${escapeHtml(table.key)}" ${index === 0 ? "" : "hidden"}>
            ${renderClassTableCard(table, index, { ...options, label })}
          </section>
        `).join("")}
      </div>
    </div>
  `;
}

function renderClassProgression({ main, all }) {

  if (!all.length) return "";
  const content = `
    ${renderClassTableTabbedBlock(main, { label: "прогрессия", primary: true, rootClass: "bestiari-ref-class-main-progression" })}
  `;

  return content;
}

function renderClassAdditionalTables({ additional }) {
  if (!additional.length) return "";

  const content = `
    ${renderClassTableTabbedBlock(additional, { label: "доп. таблица", rootClass: "bestiari-ref-class-extra-tables" })}
  `;

  return content;
}

function normalizeClassFeature(feature = {}, fallbackIndex = 0) {
  if (typeof feature === "string") {
    return {
      name: `Особенность ${fallbackIndex + 1}`,
      level: "—",
      text: feature.replace(/\s+/g, " ").trim(),
    };
  }

  const name = getClassText(feature.name || feature.title || feature.label || feature.feature_name, `Особенность ${fallbackIndex + 1}`);
  const level = getClassText(feature.level || feature.lvl || feature.character_level || feature.available_at || feature.required_level, "—");
  const text = getClassText(
    feature.text || feature.description || feature.summary || feature.content || feature.body || feature.rules,
    ""
  );

  const lines = Array.isArray(feature.paragraphs) ? feature.paragraphs.filter(p => typeof p === "string" && p.trim()) : [];
  const compact = value => value.replace(/\s+/g," ").trim();
  const paragraphs = !text || compact(lines.join(" ")) === compact(text) ? lines : [];
  return { name, level, text, paragraphs };
}

function renderAbilityBody(feature) {
  const lines = feature.paragraphs?.length ? feature.paragraphs : [feature.text || "Описание отсутствует в справочнике."];
  const cells = line => line.split("|").map(value => value.trim());
  const html = [];
  for (let i = 0; i < lines.length;) {
    const header = cells(lines[i]);
    let end = i + 1;
    if (header.length > 1 && header.every(Boolean) && !/^\d/.test(header[0])) {
      while (end < lines.length && cells(lines[end]).length === header.length) end++;
    }
    if (end === i + 1) {
      html.push(`<p>${escapeHtml(lines[i++])}</p>`);
      continue;
    }
    const rows = lines.slice(i+1,end).map(cells);
    html.push(`<div class="ability-table" tabindex="0"><table>
      <thead><tr>${header.map(h => `<th scope="col">${escapeHtml(h)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map(row => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>`);
    i = end;
  }
  return html.join("");
}

function renderClassFeatureCards(features = [], limit = null) {
  const safeFeatures = getClassArray(features)
    .map((feature, index) => normalizeClassFeature(feature, index))
    .filter((feature) => feature.name || feature.text || feature.paragraphs?.length);

  const sliced = limit ? safeFeatures.slice(0, limit) : safeFeatures;
  if (!sliced.length) return "";

  return `
    <div class="bestiari-ref-class-feature-grid">
      ${sliced.map((feature) => `
        <details class="class-ability">
          <summary>${feature.level && feature.level !== "—" ? `<span>${escapeHtml(feature.level)}</span> ` : ""}${escapeHtml(feature.name ? feature.name[0].toLocaleUpperCase("ru") + feature.name.slice(1) : "Особенность")}</summary>
          ${renderAbilityBody(feature)}
        </details>
      `).join("")}
    </div>
  `;
}

function getSubclassName(subclass = {}, index = 0) {
  return getClassText(subclass.name || subclass.ru_name || subclass.title || subclass.label || subclass.subclass_name, `Подкласс ${index + 1}`);
}

function getSubclassGroup(subclass = {}) {
  const rawLabels = [];
  const pushLabel = (value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach(pushLabel);
      return;
    }
    if (typeof value === "object") {
      pushLabel(value.name || value.title || value.label || value.value || value.text || value.code || value.slug);
      return;
    }
    const text = String(value || "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    if (text) rawLabels.push(text);
  };

  pushLabel(subclass.group);
  pushLabel(subclass.source_group);
  pushLabel(subclass.subclass_group);
  pushLabel(subclass.origin_group);
  pushLabel(subclass.bucket);
  pushLabel(subclass.category_bucket);
  pushLabel(subclass.source_type);
  pushLabel(subclass.origin);
  pushLabel(subclass.source);
  pushLabel(subclass.source_code);
  pushLabel(subclass.source_title);
  pushLabel(subclass.book);
  pushLabel(subclass.parent);
  pushLabel(subclass.category);
  pushLabel(subclass.type);
  pushLabel(subclass.tags);
  pushLabel(subclass.source_tags);
  pushLabel(subclass.flags);

  const haystack = rawLabels.join(" | ").toLowerCase();
  if (subclass.is_homebrew === true || /хоум\s*брю|home\s*brew|homebrew|custom|пользовательск|самодельн/.test(haystack)) return "Хоумбрю";
  if (/unearthed|arcana|\bua\b|playtest|плейтест|архив|неофициальн|unofficial/.test(haystack)) return "UA / unofficial";
  if (/critical role|tal[’']?dorei|explorer.*wildemount|mercers?/.test(haystack)) return "Сторонние / партнёрские";
  if (/official|player'?s handbook|player’s handbook|\bphb\b|xanathar|xgte|tasha|tcoe|scag|dmg|mordenkainen|fizban|van richten|strixhaven|spelljammer|planescape|eberron|ravnica|theros|dragonlance|официальн/.test(haystack)) return "Официальные";

  const explicit = rawLabels.find((label) => !/^(class|subclass|подкласс|подклассы|dnd\.su|dndsu|d&d|5e|класс)$/i.test(label));
  return explicit || "Без группы";
}

function getSubclassSummary(subclass = {}) {
  const paragraphs = getClassArray(subclass.paragraphs || subclass.sections || subclass.description_blocks)
    .map((item) => getClassText(item))
    .filter(Boolean);
  return getClassText(
    subclass.summary || subclass.description || subclass.text || subclass.intro || subclass.body,
    paragraphs.join(" ")
  );
}

function getSubclassFeatures(subclass = {}) {
  return getClassArray(
    subclass.features || subclass.features_round1 || subclass.class_features || subclass.abilities || subclass.traits || subclass.progression
  );
}

function renderClassSubclasses(entry = {}) {
  const data = entry.class_data || {};
  const subclasses = getClassArray(data.subclasses_round1 || data.subclasses || entry.subclasses);

  if (!subclasses.length) return "";

  const grouped = new Map();
  subclasses.forEach((subclass, index) => {
    const groupTitle = getSubclassGroup(subclass);
    const key = getClassStableKey(groupTitle, `group-${index}`);
    if (!grouped.has(key)) grouped.set(key, { key, title: groupTitle, items: [] });
    grouped.get(key).items.push({ subclass, index });
  });

  const groups = Array.from(grouped.values());
  const content = `
    <div class="bestiari-ref-class-subclasses" data-class-subclasses-root="1">
      <select aria-label="Выбрать подкласс" data-subclass-picker>
        ${groups.map(group => `<optgroup label="${escapeHtml(group.title)}">
          ${group.items.map(({subclass,index}) => `<option value="${index}">${escapeHtml(getSubclassName(subclass,index))}</option>`).join("")}
        </optgroup>`).join("")}
      </select>
      ${groups.map((group, groupIndex) => `
        <section>
          ${group.items.map(({ subclass, index }, itemIndex) => {

            const summary = getSubclassSummary(subclass);
            const features = getSubclassFeatures(subclass);
            const level = getClassText(subclass.level || subclass.available_at || subclass.required_level || subclass.source || "");
            return `
              <article class="subclass-reading" ${groupIndex || itemIndex ? "hidden" : ""} data-class-subclass-detail="${escapeHtml(group.key)}" data-class-subclass-index="${escapeHtml(String(index))}">
                ${level ? `<small>${escapeHtml(level)}</small>` : ""}
                ${summary ? `<p class="bestiari-ref-summary-text">${escapeHtml(summary)}</p>` : ""}
                ${renderClassFeatureCards(features)}
              </article>
            `;
          }).join("")}
        </section>
      `).join("")}
    </div>
  `;

  return content;
}

function renderClassFeatures(data = {}) {
  const features = getClassArray(data.features_round1 || data.features || data.class_features);
  if (!features.length) return "";
  const content = renderClassFeatureCards(features);

  return content;
}

function subclassGains(selected, level) {
  const gains = [];
  for (const feature of getSubclassFeatures(selected)) {
    const lines = feature.paragraphs;
    if (Array.isArray(lines) && /^уровень[^|]*\|\s*заклинания\s*$/i.test(lines[0])) {
      const row = lines.slice(1).find(line => Number(String(line).split("|")[0]) === level);
      if (row) {
        const previous = gains.at(-1);
        const intro = previous?.name && feature.name?.toLowerCase().startsWith(previous.name.toLowerCase()+" ") &&
          /на указанных уровнях/i.test(previous.text) ? gains.pop().text : "";
        gains.push({ name:feature.name, level, spells:row.slice(row.indexOf("|")+1).trim(), intro });
      }
    } else if (Number(feature.level) === level) gains.push(feature);
  }
  return gains;
}

function renderSubclassGains(traits) {
  return traits.map(trait => {
    if (!trait.spells) return renderClassFeatureCards([trait]);
    return `<div class="gain-name"><strong>${escapeHtml(trait.name)}</strong>
      <p>${escapeHtml(trait.spells)}</p>
      ${trait.intro ? `<details><summary>Как это работает</summary><p>${escapeHtml(trait.intro)}</p></details>` : ""}
    </div>`;
  }).join("");
}

function renderLevelGuide(data, main) {
  const table = data.progression_tables_round1?.[main?.sourceIndex] || data.main_progression_table;
  const headers = table?.headers || [];
  const skills = headers.indexOf("Умения");
  if (skills < 0 || !Array.isArray(table.rows)) return "";
  const rows = table.rows.filter(r => /^\+\d+$/.test(r[1]) && Number(r[0]) > 0);
  if (!rows.length) return "";
  const slotStart = headers.indexOf("Ячейки заклинаний");
  const slots = slotStart >= 0 && table.rows[0][1] === "2" ? table.rows[0] : [];
  const key = name => String(name).toLowerCase().replace(/ё/g,"е").trim();
  const features = new Map(getClassArray(data.features_round1).filter(f => f?.name).map(f => [key(f.name),f]));
  const names = row => {
    const parts = String(row[skills] || "").split(/,\s*(?![^()]*\))/).map(n => n.trim()).filter(n => n && !/^[-–—]$/.test(n));
    const result = [];
    for (let i=0; i<parts.length;) {
      let end = parts.length;
      while (end > i+1 && !features.has(key(parts.slice(i,end).join(", ")))) end--;
      result.push(parts.slice(i,end).join(", "));
      i = end;
    }
    return result;
  };
  const blank = value => !value || /^[-–—]$/.test(String(value).trim());
  const levels = rows.map(row => {
    const gains = names(row);
    for (const [label,feature] of features) {
      if (Number(feature.level) !== Number(row[0]) || !/опциональн/i.test(feature.text?.slice(0,90))) continue;
      const merged = gains.findIndex(n => key(n).endsWith(" "+label));
      if (merged >= 0) gains.splice(merged,1,gains[merged].slice(0,-label.length).trim(),feature.name);
    }
    return gains;
  });
  const seen = new Set();
  const pages = rows.map((row,index) => {
    const prev = rows[index-1];
    const gains = levels[index];
    const rewards = gains.map(name => {
      const id = key(name).replace(/\s*\(.*\)$/, "");
      const match = features.get(id);
      const text = match?.text || "";
      const option = /опциональн|необязательн/i.test(text.slice(0,90));
      const choice = /выберите|вы выбираете|вы должны выбрать|можете повысить значение одной|вы даёте клятву/i.test(text.slice(0,320));
      const subclass = /^умени[ея] /i.test(name) && !match;
      const repeat = seen.has(id);
      seen.add(id);
      const kind = option && /заменяющ/i.test(text.slice(0,130)) ? "Вместо другого умения" : option ? "Опционально" : subclass ? "От подкласса" : choice ? "На выбор" :
        repeat || /^улучшени/i.test(name) ? "Развитие умения" : "От класса";
      const title = `<small class="gain-kind">${kind}</small>${escapeHtml(name)}`;
      if (!text) return `<div class="gain-name" ${subclass ? "data-path-placeholder" : ""}>${title}</div>`;
      return `<details><summary>${title}</summary>${renderAbilityBody(normalizeClassFeature(match))}</details>`;
    });
    const stats = [];
    row.forEach((value,i) => {
      if (!i || i === skills || blank(value)) return;
      const label = slots.length && i >= slotStart ? `Ячейки ${slots[i-slotStart]}-го круга` : headers[i]?.replace(/\s+[а-яА-Я]{2}$/, "");
      if (!label) return;
      const old = prev?.[i];
      const change = !blank(old) && old !== value ? escapeHtml(old)+" → " : "";
      stats.push(`<div><span>${escapeHtml(label)}</span><b>${change}${escapeHtml(value)}</b></div>`);
    });
    return `<section data-level-panel="${index}" data-class-level="${Number(row[0])}" ${index ? "hidden" : ""}>
      <h4>Умения класса · ${escapeHtml(row[0])} ур.</h4>
      ${rewards.join("") || "<p>Новые умения в таблице не указаны.</p>"}
      <div data-path-rewards></div>
      <h4>Показатели на этом уровне</h4><div class="level-stats">${stats.join("")}</div>
      ${rows[index+1] ? `<button type="button" class="level-path" data-next-level="${index+1}">Далее · ${escapeHtml(rows[index+1][0])} ур. — ${escapeHtml(levels[index+1].join(", ") || "Показатели класса")} →</button>` : ""}
    </section>`;
  });
  return `<div class="level-guide"><label>Уровень класса
    <select data-level-choice>${rows.map((r,i) => `<option value="${i}">${escapeHtml(r[0])} уровень</option>`).join("")}</select>
    </label><div data-path-slot></div>${pages.join("")}</div>`;
}

function renderClassSection(entry) {
  const data = entry.class_data;
  if (!data) return "";

  const tables = splitClassProgressionTables(data);
  return renderGuideTabs("Разделы класса", [
    ["По уровням", renderLevelGuide(data,tables.main[0])],
    ["Обзор", renderInfoPanels(entry) + renderFullDescription(entry)],
    ["Подклассы", renderClassSubclasses(entry)],
    ["Умения", renderClassFeatures(data)],
    ["Весь класс", renderClassProgression(tables)],
    ["Таблицы", renderClassAdditionalTables(tables)],
  ]);
}

function renderGuideTabs(label, pages) {
  const sections = pages.filter(([,html]) => html?.trim());
  return `<div class="class-guide">
    <div class="class-switch" role="group" aria-label="${escapeHtml(label)}">
      ${sections.map(([label],i) => `<button type="button" aria-pressed="${i===0}" data-class-page="${i}">${label}</button>`).join("")}
    </div>
    ${sections.map(([,html],i) => `<div data-class-content="${i}" ${i ? "hidden" : ""}>${html}</div>`).join("")}
  </div>`;
}

function renderRaceTraitCards(traits = [], limit = null) {
  const safeTraits = getClassArray(traits)
    .map((trait, index) => normalizeRaceTrait(trait, index))
    .filter((trait) => trait.name || trait.text);
  const sliced = limit ? safeTraits.slice(0, limit) : safeTraits;
  if (!sliced.length) return "";

  return `
    <div class="bestiari-ref-race-trait-grid">
      ${sliced.map((trait) => `
        <article class="bestiari-ref-race-trait-card">
          <div class="bestiari-ref-race-trait-head">
            <strong>${escapeHtml(trait.name || "Особенность")}</strong>
            <span>${escapeHtml(getRaceKindLabel(trait.kind))}</span>
          </div>
          ${trait.text ? `<p>${escapeHtml(trait.text)}</p>` : ""}
        </article>
      `).join("")}
    </div>
  `;
}

function splitRaceVariants(variants = []) {
  const normalized = getClassArray(variants)
    .map((variant, index) => normalizeRaceVariant(variant, index))
    .filter((variant) => variant.title);

  const mechanical = [];
  const lore = [];

  normalized.forEach((variant) => {
    const relation = String(variant.relationship_guess || "").toLowerCase();
    if (relation.includes("ethnicity") || relation.includes("lore")) lore.push(variant);
    else mechanical.push(variant);
  });

  return { mechanical, lore, all: normalized };
}

function normalizeRaceVariantLookup(value = "") {
  return String(value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\b(scag|rlw|mtf|mot|egw|ftd|ua|hb)\b/gi, " ")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getRaceVariantLookupStems(value = "") {
  return normalizeRaceVariantLookup(value)
    .split(" ")
    .map((word) => word.trim())
    .filter((word) => word.length > 2)
    .map((word) => {
      let normalized = word
        .replace(/(ыми|ими|ого|ему|ому|ыми|ими|ая|яя|ые|ие|ый|ий|ой|ое|ее|ых|их|ам|ям|ов|ев|ей|а|я|ы|и)$/u, "");
      if (normalized.length < 4) normalized = word;
      return normalized.slice(0, Math.min(normalized.length, 8));
    });
}

function raceVariantTextMatches(variantTitle = "", candidateTitle = "", candidateFullText = "") {
  const variantKey = normalizeRaceVariantLookup(variantTitle);
  const titleKey = normalizeRaceVariantLookup(candidateTitle);
  const fullKey = normalizeRaceVariantLookup(candidateFullText);
  if (!variantKey || (!titleKey && !fullKey)) return false;

  if (titleKey && (titleKey === variantKey || titleKey.includes(variantKey) || variantKey.includes(titleKey))) return true;

  const stems = getRaceVariantLookupStems(variantTitle);
  if (stems.length) {
    const titleStemHit = titleKey && stems.every((stem) => titleKey.includes(stem));
    if (titleStemHit) return true;

    const usefulStemCount = stems.filter((stem) => stem.length >= 4).length;
    if (usefulStemCount >= 2 && stems.filter((stem) => fullKey.includes(stem)).length >= usefulStemCount) return true;
    if (usefulStemCount === 1 && stems.some((stem) => stem.length >= 5 && titleKey.includes(stem))) return true;
  }

  return false;
}

function getRaceVariantDetail(variant = {}, options = {}) {
  const title = getClassText(variant.title || variant.name || variant.ru_name || "", "");
  const directText = getClassText(variant.text || variant.description || variant.summary || variant.body || "", "");
  if (directText) {
    return {
      title,
      text: directText,
      source: variant.group_title || variant.source || "",
      found: true,
    };
  }

  const entry = options.entry || {};
  const fullDescription = getClassArray(entry.full_description || entry.fullDescription || []);
  const groupTitle = getClassText(variant.group_title || variant.group || "", "");
  const candidates = [];

  fullDescription.forEach((line, index) => {
    const text = getClassText(line, "");
    if (!text) return;
    const colonIndex = text.indexOf(":");
    const heading = colonIndex > -1 ? text.slice(0, colonIndex).trim() : "";
    const body = colonIndex > -1 ? text.slice(colonIndex + 1).trim() : text;
    const isTitleMatch = raceVariantTextMatches(title, heading || text, text);
    const isGroupMatch = groupTitle && raceVariantTextMatches(groupTitle, heading || text, text) && normalizeRaceVariantLookup(text).includes(normalizeRaceVariantLookup(title));
    if (!isTitleMatch && !isGroupMatch) return;

    let score = 0;
    if (isTitleMatch) score += 10;
    if (heading && normalizeRaceVariantLookup(heading) === normalizeRaceVariantLookup(title)) score += 20;
    if (body.length > 80) score += 4;
    if (index < 16) score += 1;
    candidates.push({ heading: heading || title, body, text, score });
  });

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (best) {
    const text = best.body || best.text;
    return {
      title: best.heading || title,
      text: text.length > 1200 ? `${text.slice(0, 1200).trim()}…` : text,
      source: groupTitle,
      found: true,
    };
  }

  return {
    title,
    text: "Отдельного описания этой разновидности пока нет.",
    source: groupTitle,
    found: false,
  };
}

function renderRaceVariantCards(variants = [], options = {}) {
  const safeVariants = getClassArray(variants)
    .map((variant, index) => normalizeRaceVariant(variant, index))
    .filter((variant) => variant.title);
  if (!safeVariants.length) return "";

  const icon = options.icon || "◇";
  return `
    <div class="bestiari-ref-race-variant-grid ${options.lore ? "is-lore" : ""}">
      ${safeVariants.map((variant, index) => {
        const detail = getRaceVariantDetail(variant, options);
        return `
          <article class="bestiari-ref-race-variant-card ${detail.found ? "has-detail" : "has-soft-detail"}">
            <button class="bestiari-ref-race-variant-trigger" type="button" data-race-variant-toggle="${escapeHtml(String(index))}" aria-expanded="false">
              <span class="bestiari-ref-race-variant-mark">${escapeHtml(icon)}</span>
              <span class="bestiari-ref-race-variant-main">
                <span class="bestiari-ref-race-variant-title">${escapeHtml(variant.title)}</span>
                ${variant.group_title && variant.group_title !== "Разновидности" ? `<small>${escapeHtml(variant.group_title)}</small>` : ""}
              </span>
              <span class="variant-sign" aria-hidden="true"></span>
            </button>
            <div class="bestiari-ref-race-variant-detail" data-race-variant-detail hidden>
              ${detail.title && detail.title !== variant.title ? `<strong>${escapeHtml(detail.title)}</strong>` : ""}
              <p>${escapeHtml(detail.text)}</p>
              ${variant.url ? `<a href="${escapeHtml(variant.url)}" target="_blank" rel="noreferrer">Источник</a>` : ""}
            </div>
          </article>
        `;
      }).join("")}
    </div>
  `;
}

function renderRaceTables(data = {}) {
  const tables = getClassArray(data.tables_round2 || data.tables || [])
    .map((table, index) => {
      const normalized = normalizeClassTable(table, index);
      if (!normalized) return null;
      return {
        ...normalized,
        key: getClassStableKey(`${normalized.title || "race-table"}-${index}`, `race-table-${index}`),
      };
    })
    .filter(Boolean);

  if (!tables.length) return "";

  return renderBestiariDrawer(
    "Таблицы расы / происхождения",
    `<div class="bestiari-ref-class-table-hint">Сохранённые таблицы источника: имена, лорные варианты, случайные черты, метки или опциональные материалы. Они свернуты, чтобы карточка не превращалась в простыню.</div>${renderClassTableTabbedBlock(tables, { label: "таблица", rootClass: "bestiari-ref-race-extra-tables" })}`,
    {
      icon: "▥",
      meta: String(tables.length),
      open: false,
      className: "bestiari-ref-race-tables-drawer",
    }
  );
}

function renderRaceSpellRefs(data = {}) {
  const refs = normalizeRaceSourceRefs(data.spell_refs_round2 || data.spell_refs_round1 || []);
  if (!refs.length) return "";

  return renderBestiariDrawer(
    "Связанные заклинания",
    `<div class="bestiari-ref-related-list bestiari-ref-race-spell-list">${refs.map((ref) => `<button type="button" data-bestiari-related="${escapeHtml(ref.title)}">${escapeHtml(ref.title)}</button>`).join("")}</div>`,
    {
      icon: "✧",
      meta: String(refs.length),
      open: false,
      className: "bestiari-ref-race-spells-drawer",
    }
  );
}


function renderRaceLore(entry = {}) {
  const body = getClassArray(entry.body || []).filter(Boolean);
  const full = getClassArray(entry.full_description || entry.fullDescription || []).filter(Boolean);
  const paragraphs = [...new Set([...body,...full].map(item => getClassText(item,"")).filter(text => text && text !== entry.summary))];
  if (!paragraphs.length) return "";
  return `<div class="bestiari-ref-description-flow bestiari-ref-race-lore-flow">
    ${paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join("")}
  </div>`;
}

function renderRaceVariantTraitReview(data = {}) {
  const assigned = getClassArray(data.variant_traits_round2 || []);
  const unassigned = getClassArray(data.variant_traits_unassigned_round2 || []);
  const traits = [...assigned, ...unassigned];
  if (!traits.length) return "";

  const content = `
    <p class="muted">Проверьте по источнику, к какой подрасе относится каждая черта.</p>
    ${renderRaceTraitCards(traits)}
  `;

  return renderBestiariDrawer("Черты для сверки", content, {
    icon: "◇",
    meta: String(traits.length),
    open: false,
    className: "bestiari-ref-race-variant-traits-drawer",
  });
}

function renderRaceSection(entry) {
  const data = entry.race_data;
  if (!data) return "";

  const allTraits = getClassArray(data.traits_round2 || data.traits_round1 || []);
  const baseTraitsRaw = getClassArray(data.base_traits_round2 || data.base_traits || []);
  const variants = getClassArray(data.variants_round2 || data.variant_refs_round2 || []);
  const { mechanical, lore } = splitRaceVariants(variants);
  const separated = Array.isArray(data.base_traits_round2) || Array.isArray(data.base_traits);
  const traits = separated ? baseTraitsRaw : allTraits;
  const review = renderRaceVariantTraitReview(data);
  const variantsHtml = renderRaceVariantCards(mechanical, { entry, data });
  const culture = renderRaceVariantCards(lore, { icon:"◎", lore:true, entry, data });
  return renderGuideTabs("Разделы расы", [
    ["Обзор", renderInfoPanels(entry)],
    ["Подрасы", variantsHtml + review],
    ["Черты", traits.length ? `<h4>${separated ? "Общие черты расы" : "Черты из источника"}</h4>${renderRaceTraitCards(traits)}` : ""],
    ["Лор", culture + renderRaceLore(entry)],
    ["Справка", renderRaceSpellRefs(data) + renderRaceTables(data)],
  ]);
}

function backgroundField(fields, key) {
    const raw = getClassText(fields[`${key}_raw`], "").replace(/\s+([,.;)])/g, "$1");
    const fallback = getClassArray(fields[`${key}_guess`]).map(item => getClassText(item, "")).filter(Boolean);
    return raw || fallback.join(", ");
}

function renderBackgroundFields(data = {}, equipment = false) {
  const fields = data.fields || {};
  const cards = [
    ["skill_proficiencies", "Навыки"],
    ["tool_proficiencies", "Инструменты"],
    ["languages", "Языки"],
    ["equipment", "Снаряжение"],
  ].filter(([key]) => (key === "equipment") === equipment).map(([key, label]) => {
    const text = backgroundField(fields, key);
    if (!text) return "";
    return `<article class="bestiari-ref-background-field-card ${key === "equipment" ? "is-wide" : ""}">
      <strong>${label}</strong><p>${key === "skill_proficiencies" ? skillText(text, escapeHtml) : escapeHtml(text)}</p>
    </article>`;
  }).join("");
  return cards ? `<div class="bestiari-ref-background-field-grid">${cards}</div>` : "";
}

function renderBackgroundFeature(data = {}) {
  const feature = data.feature || {};
  const name = getClassText(feature.name || feature.title || "", "");
  const text = getClassText(feature.text || "", "");
  if (!name && !text) return "";

  const heading = name === name.toUpperCase() ? name.charAt(0) + name.slice(1).toLowerCase() : name;
  return renderBestiariDrawer(
    heading || "Умение предыстории",
    `<div class="bestiari-ref-background-feature">
      ${text ? `<p>${escapeHtml(text)}</p>` : `<p class="muted">Текст умения сохранён в полном источнике, но не был уверенно выделен.</p>`}
    </div>`,
    {
      icon: "✦",
      open: true,
      className: "bestiari-ref-background-feature-drawer",
    }
  );
}

function renderBackgroundVariants(data = {}) {
  const variants = getClassArray(data.variants_round1 || data.variants || []).filter((variant) => variant && typeof variant === "object");
  if (!variants.length) return "";
  const content = `
    <div class="bestiari-ref-background-variant-list">
      ${variants.map((variant) => `
        <article class="bestiari-ref-background-variant-card">
          <strong>${escapeHtml(variant.title || variant.name || "Вариант")}</strong>
          ${variant.text ? `<p>${escapeHtml(variant.text)}</p>` : ""}
        </article>
      `).join("")}
    </div>
  `;
  return renderBestiariDrawer("Варианты предыстории", content, {
    icon: "◇",
    meta: String(variants.length),
    open: false,
    className: "bestiari-ref-background-variants-drawer",
  });
}

function renderBackgroundTablesBlock(title, tables, options = {}) {
  const normalized = getClassArray(tables)
    .map((table, index) => normalizeClassTable(table, index))
    .filter(Boolean)
    .map((table, index) => ({
      ...table,
      key: getClassStableKey(`${title}-${table.title || "table"}-${index}`, `background-table-${index}`),
    }));
  if (!normalized.length) return "";

  return renderBestiariDrawer(
    title,
    renderClassTableTabbedBlock(normalized, { label: "таблица", rootClass: "bestiari-ref-background-tables" }),
    {
      icon: options.icon || "▥",
      meta: String(normalized.length),
      open: options.open === true,
      className: options.className || "bestiari-ref-background-tables-drawer",
    }
  );
}

function renderBackgroundText(entry = {}) {
  const full = normalizeTextBlock(entry.full_description || entry.fullDescription);
  const lines = [...new Set([...normalizeTextBlock(entry.summary), ...normalizeTextBlock(entry.body), ...full])]
    .filter(line => !full.some(paragraph => paragraph.length > line.length && paragraph.startsWith(line)));
  if (!lines.length) return "";
  return `<div class="bestiari-ref-description-flow bestiari-ref-background-full-flow">${lines.map(line => `<p>${escapeHtml(line)}</p>`).join("")}</div>`;
}

function renderBackgroundSection(entry) {
  const data = entry.background_data;
  if (!data) return "";
  const description = getClassText(data.description, "") || entry.summary || "";
  const lead = description.split(/(?:^|\s)(?:Владение (?:навыками|инструментами)|Языки|Снаряжение)\s*:/iu, 1)[0].trim();
  const intro = lead ? `<p class="origin-intro">${escapeHtml(lead.length > 520 ? truncateText(lead, 520) : lead)}</p>` : "";
  const guide = renderGuideTabs("Разделы предыстории", [
    ["Обзор", renderBackgroundFields(data) + intro + renderBackgroundFeature(data)],
    ["Снаряжение", renderBackgroundFields(data, true)],
    ["Варианты", renderBackgroundVariants(data) + renderBackgroundTablesBlock("Специализация", data.option_tables_round1, {open:true})],
    ["Характер", renderBackgroundTablesBlock("Черты характера и идеалы", data.personality_tables_round1, {open:true}) + renderBackgroundTablesBlock("Дополнительные таблицы", data.other_tables_round1)],
    ["Источник", renderInfoPanels(entry) + renderBackgroundText(entry) + renderNamedList("Проверка данных", getClassArray(data.lss_ready?.review_flags || entry.quality?.flags || []), false)],
  ]);
  return `<section class="background-sheet">${guide}</section>`;
}

function renderLoreSheet(entry) {
  const deity = entry.deity_data;
  const lore = entry.lore_data;
  const full = deity?.full_lore || {};
  const seen = new Set();
  const flow = values => normalizeTextBlock(values).map(line => line
    .replace(/\s+([,.;!?)]|$)/g, "$1").replace(/\(\s+/g, "("))
    .filter(line => {
      if (!line || seen.has(line)) return false;
      seen.add(line);
      return true;
    }).map(line => `<p>${escapeHtml(line)}</p>`).join("");
  const drawer = (title, values) => renderBestiariDrawer(title, flow(values));
  const links = (title, names) => {
    const labels = [...new Set(names || [])];
    if (!labels.length) return "";
    const buttons = labels.map(name => {
      const match = BESTIARI_STATE.entries.find(item => (!deity || item.category === "gods") && (item.id === name || item.title === name) && canViewCodexEntry(item));
      if (!match) return /^(lore|god|faction|location|event)-/.test(name) ? "" : `<span>${escapeHtml(name)}</span>`;
      return `<button type="button" data-bestiari-related="${escapeHtml(match.id)}">${escapeHtml(match.title)}</button>`;
    }).join("");
    return buttons ? `<section><strong>${title}</strong><div class="world-links">${buttons}</div></section>` : "";
  };
  if (lore) {
    const overview = entry.full_description.filter(text => text.startsWith("Что это:")).map(text => text.slice(8).trim());
    const body = entry.body.filter(line => line !== entry.summary);
    const prefix = body.join(" ");
    const additions = [];
    if (prefix && overview[0]?.startsWith(prefix)) {
      const suffix = overview[0].slice(prefix.length).trim();
      if (suffix) additions.push(suffix);
      overview.splice(0, 1, ...body);
    }
    const event = historicalEvent(entry);
    const lead = flow(entry.summary);
    const article = flow(overview.length ? overview : body);
    const notes = flow(lore.player_takeaways);
    return `<section class="lore-sheet lore-article">
      ${event ? `<div class="realm-facts">
        <section><h4>Причина</h4><p>${escapeHtml(event.cause)}</p></section>
        <section><h4>Последствия</h4><p>${escapeHtml(event.result)}</p></section>
      </div>${links("Участники",event.participants)}` : lead ? `<div class="lore-lead">${lead}</div>` : ""}
      ${event ? renderBestiariDrawer("Обзор", lead + article, {open: BESTIARI_STATE.detailOpen}) : article ? `<section><h4>Обзор</h4>${article}</section>` : ""}
      ${notes ? `<section class="lore-notes"><h4>Что важно игроку</h4>${notes}</section>` : ""}
      ${BESTIARI_STATE.role === "gm" ? drawer("Идеи для мастера", lore.gm_hooks) : ""}
      ${links("Связанные статьи", event ? entry.related.filter(id => !BESTIARI_STATE.entries.some(item =>
        item.id === id && event.participants.includes(item.title))) : entry.related)}
      ${drawer("Дополнения к статье", additions)}
      ${event ? `<div class="realm-sources">Хронология · Forgotten Realms Wiki ${event.sources.map((url,i) => `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">Источник ${i+1}</a>`).join(" ")}</div>` : ""}
    </section>`;
  }
  const paragraphs = normalizeTextBlock(full.paragraphs);
  const sections = full.sections || [];
  const intro = paragraphs.length ? paragraphs.shift() : entry.body[0] || entry.summary || "";
  const stop = intro.length > 300 ? intro.search(/(?<=.{100})[.!?]\s+(?=[А-ЯЁA-Z])/u) : -1;
  const lead = stop < 0 ? intro : intro.slice(0, stop + 1);
  if (stop >= 0) paragraphs.unshift(intro.slice(stop + 1).trim());
  const alignment = deityAlignment(deity);
  const facts = [
    ["Сферы влияния", deity.portfolio?.join(", ")],
    ["Пантеон", deity.pantheon], ["Мировоззрение", alignment],
    ["Символ", deity.symbol], ["План", deity.home_plane],
    ["Сеттинг", deity.setting], ["Имя на английском", deity.en_name],
  ].filter(([, value]) => value && value !== "—").map(([label, value]) => ({label, value}));
  const review = [...(deity.domains_legacy_raw || []), ...(deity.domains_unresolved || []), ...(deity.classification_flags || []).map(localizeCodexValue)];
  const primary = facts.filter(f => ["Пантеон","Мировоззрение","Символ","Сферы влияния"].includes(f.label));
  return `<section class="lore-sheet deity-sheet">
    ${renderBestiariInfoGrid(primary,"god-facts")}
    ${flow(lead)}
    ${deity.domains_5e_candidate?.length ? `<section><strong>Возможные домены 5e</strong>${renderTagGroup(deity.domains_5e_candidate.map(localizeCodexValue))}</section>` : ""}
    ${links("Союзники", deity.allies)}
    ${links("Противники", deity.enemies)}
    ${renderBestiariDrawer("Сведения о божестве", renderBestiariInfoGrid(facts.filter(f => !primary.includes(f))))}
    ${renderNamedList("Почитатели", deity.worshippers)}
    ${drawer("Описание", paragraphs.length || sections.length ? paragraphs : [...entry.body, ...entry.full_description])}
    ${sections.map(section => drawer(section.title || "Подробнее", section.paragraphs?.length ? section.paragraphs : section.text)).join("")}
    ${drawer("Учение", full.dogma)}
    ${drawer("Церковь и культ", full.church)}
    ${BESTIARI_STATE.role === "gm" ? renderNamedList("Проверка данных", review) : ""}
  </section>`;
}

function renderMonsterSupplementalSections(entry) {
  const supplemental = Array.isArray(entry?.monster_data?.supplemental_entries)
    ? entry.monster_data.supplemental_entries
    : [];
  if (!supplemental.length) return "";

  const content = `
    <div class="bestiari-ref-named-list bestiari-ref-monster-supplemental-list">
      ${supplemental.map((item) => {
        if (typeof item === "string") return `<div><span>◇</span><p>${escapeHtml(item)}</p></div>`;
        const source = item.source_section ? `<em>${escapeHtml(item.source_section)}</em>` : "";
        return `
          <div>
            <span>◇</span>
            <p>
              <strong>${escapeHtml(item.name || item.title || "Дополнительный материал")}</strong>
              ${source}
              ${item.text ? `<br>${escapeHtml(item.text)}` : ""}
            </p>
          </div>
        `;
      }).join("")}
    </div>
  `;

  return renderBestiariDrawer("Лор / опциональные материалы", content, {
    icon: "◇",
    meta: String(supplemental.length),
    open: false,
    className: "bestiari-ref-monster-supplemental-drawer",
  });
}



function normalizeMonsterRawFallbackLine(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

function getMonsterRawFallbackBuckets(entry = {}) {
  if (!entry || entry.category !== "monsters") return [];

  const buckets = entry.section_buckets || entry.monster_data?.section_buckets || {};
  const monsterRaw = entry.monster_data?.raw_preserved || entry.monster_data?.raw || {};
  const rawFields = entry.raw_fields || {};
  const collected = [];
  const seen = new Set();

  const pushBucket = (label, lines, maxLines = 220) => {
    const normalized = normalizeTextBlock(lines)
      .map(normalizeMonsterRawFallbackLine)
      .filter(Boolean)
      .filter((line) => !/^свернуть$/i.test(line))
      .filter((line) => !/^развернуть$/i.test(line))
      .filter((line) => !/^комментар/i.test(line))
      .filter((line) => !/^оставить комментар/i.test(line))
      .slice(0, maxLines);

    const unique = [];
    for (const line of normalized) {
      const key = `${label}::${line.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(line);
    }
    if (unique.length) collected.push({ label, lines: unique });
  };

  const bucketMap = [
    ["Базовый статблок", buckets.core?.raw_lines || buckets.statblock?.raw_lines || buckets.header?.raw_lines],
    ["Особенности", buckets.traits?.raw_lines],
    ["Действия", buckets.actions?.raw_lines],
    ["Бонусные действия", buckets.bonus_actions?.raw_lines],
    ["Реакции", buckets.reactions?.raw_lines],
    ["Легендарные действия", buckets.legendary_actions?.raw_lines],
    ["Мифические действия", buckets.mythic_actions?.raw_lines],
    ["Действия логова", buckets.lair_actions?.raw_lines],
    ["Региональные эффекты", buckets.regional_effects?.raw_lines],
  ];

  for (const [label, lines] of bucketMap) pushBucket(label, lines);

  const fallbackRawLines = [
    monsterRaw.statblock_lines,
    monsterRaw.raw_lines,
    monsterRaw.page_lines,
    rawFields.statblock_lines,
    rawFields.raw_lines,
    rawFields.page_lines,
    entry.raw_lines,
  ];

  if (!collected.length) {
    for (const lines of fallbackRawLines) {
      const normalized = normalizeTextBlock(lines);
      if (normalized.length) {
        const startIndex = normalized.findIndex((line) => /^(класс доспеха|хиты|скорость|сил\b|действия|особенности|легендарные действия|мифические действия)/i.test(String(line || "").trim()));
        pushBucket("Сырой статблок", startIndex >= 0 ? normalized.slice(startIndex) : normalized, 260);
        break;
      }
    }
  }

  return collected;
}

function isMonsterRawFallbackUseful(entry = {}, buckets = []) {
  if (!buckets.length) return false;
  const sb = entry.statblock || {};
  const normalizedCount = [
    sb.traits,
    sb.actions,
    sb.bonus_actions,
    sb.reactions,
    sb.legendary_actions,
    sb.mythic_actions,
    sb.lair_actions,
    sb.regional_effects,
  ].reduce((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0);

  const rawLineCount = buckets.reduce((sum, bucket) => sum + (bucket.lines?.length || 0), 0);
  const needsReview = Boolean(entry.review?.needs_review || entry.monster_data?.review?.needs_review);
  return rawLineCount >= 8 && (normalizedCount <= 3 || needsReview || rawLineCount > normalizedCount * 3);
}

function renderMonsterRawStatblockFallback(entry) {
  const buckets = getMonsterRawFallbackBuckets(entry);
  if (!isMonsterRawFallbackUseful(entry, buckets)) return "";

  const total = buckets.reduce((sum, bucket) => sum + (bucket.lines?.length || 0), 0);
  const content = `
    <div class="bestiari-ref-monster-raw-block">
      ${buckets.map((bucket) => `
        <section class="bestiari-ref-monster-raw-section">
          <h4>${escapeHtml(bucket.label || "Секция")}</h4>
          <div class="bestiari-ref-monster-raw-lines">
            ${(bucket.lines || []).map((line, index) => {
              const isHeading = /^(действия|бонусные действия|реакции|легендарные действия|мифические действия|действия логова|региональные эффекты|особенности|класс доспеха|хиты|скорость|сил\b|лов\b|тел\b|инт\b|мдр\b|хар\b)/i.test(line);
              return `<div class="bestiari-ref-monster-raw-line ${isHeading ? "is-heading" : ""}"><b>${escapeHtml(String(index + 1).padStart(2, "0"))}</b><span>${escapeHtml(line)}</span></div>`;
            }).join("")}
          </div>
        </section>
      `).join("")}
    </div>
  `;

  return renderBestiariDrawer("Исходный текст боевых правил", content, {
    icon: "☠",
    meta: `${total} строк`,
    open: !entry.statblock?.actions?.length,
    className: "bestiari-ref-monster-raw-drawer",
  });
}

function renderMonsterReview(entry) {
  if (!entry?.monster_data && !entry?.review && !entry?.section_buckets) return "";
  const review = entry.review || entry.monster_data?.review || {};
  const quality = entry.quality || entry.monster_data?.quality || {};
  const buckets = entry.section_buckets || entry.monster_data?.section_buckets || {};
  const rawActionCount = buckets?.actions?.raw_lines?.length || 0;
  const rawLegendaryCount = buckets?.legendary_actions?.raw_lines?.length || 0;
  const rawMythicCount = buckets?.mythic_actions?.raw_lines?.length || 0;
  const categories = Array.isArray(review.categories) ? review.categories : [];
  const flags = Array.isArray(review.flags) ? review.flags : [];
  const needsReview = review.needs_review ? "Да" : "Нет";

  const isItemReview = Boolean(entry.item_data);
  const itemRaw = entry.item_data?.raw_preserved || {};
  const itemDescriptionLines = normalizeTextBlock(itemRaw.description_lines || entry.body || entry.full_description);
  const itemSourceLines = normalizeTextBlock(itemRaw.page_lines || itemRaw.item_block_lines || []);
  const content = isItemReview ? `
    ${renderBestiariInfoGrid([
      { label: "Review", value: needsReview },
      { label: "Приоритет", value: review.priority || "—" },
      { label: "Строк описания", value: itemDescriptionLines.length || quality.line_count || "—" },
      { label: "Строк источника", value: itemSourceLines.length || quality.line_count || "—" },
      { label: "Site noise", value: entry.site_noise_lines?.length || itemRaw.site_noise_lines?.length || "—" },
    ])}
    ${categories.length ? renderNamedList("Категории проверки", categories) : ""}
    ${flags.length ? renderNamedList("Флаги", flags) : ""}
    ${review.policy ? `<div class="bestiari-ref-source-hint"><span>${escapeHtml(review.policy)}</span></div>` : ""}
  ` : `
    ${renderBestiariInfoGrid([
      { label: "Review", value: needsReview },
      { label: "Приоритет", value: review.priority || "—" },
      { label: "Строк raw", value: quality.line_count || "—" },
      { label: "Raw действий", value: rawActionCount || "—" },
      { label: "Raw легендарок", value: rawLegendaryCount || "—" },
      { label: "Raw мифических", value: rawMythicCount || "—" },
      { label: "Site noise", value: entry.site_noise_lines?.length || entry.monster_data?.site_noise_count || "—" },
    ])}
    ${categories.length ? renderNamedList("Категории проверки", categories) : ""}
    ${flags.length ? renderNamedList("Флаги", flags) : ""}
    ${review.policy ? `<div class="bestiari-ref-source-hint"><span>${escapeHtml(review.policy)}</span></div>` : ""}
  `;

  return renderBestiariDrawer("Проверка данных", content, {
    icon: "!",
    meta: review.needs_review ? "Нужна сверка" : "",
    open: false,
    className: "bestiari-ref-monster-review-drawer"
  });
}

function renderRelated(entry) {
  if (!entry.related?.length) return "";
  return renderBestiariDrawer(
    "Связанные сущности",
    `<div class="bestiari-ref-related-list">${entry.related.map((rel) => `<button type="button" data-bestiari-related="${escapeHtml(rel)}">${escapeHtml(rel)}</button>`).join("")}</div>`,
    { icon: "⇄", meta: String(entry.related.length) }
  );
}


function renderWorldSheet(entry) {
  const place = entry.location_data;
  const faction = entry.faction_data;
  const used = new Set();
  const key = text => String(text).replace(/[’‘]/g, "'").trim().toLowerCase();
  const locations = [];
  const targets = new Map();
  for (const candidate of BESTIARI_STATE.entries) {
    if (["locations", "factions"].includes(candidate.category) && canViewCodexEntry(candidate)) {
      targets.set(key(candidate.title), candidate.id);
      if (faction && candidate.location_data && normalizeTextBlock(candidate.location_data.factions).some(name => key(name) === key(entry.title))) locations.push(candidate.title);
    }
  }
  const links = (label, values) => {
    const names = [...new Set(normalizeTextBlock(values))];
    if (!names.length) return "";
    const rows = names.map(name => {
      used.add(name);
      const id = targets.get(key(name));
      return id ? `<button type="button" data-bestiari-related="${escapeHtml(id)}">${escapeHtml(name)}</button>`
        : `<span>${escapeHtml(name)}</span>`;
    });
    return `<section><strong>${label}</strong><div class="world-links">${rows.join("")}</div></section>`;
  };
  const ranks = faction ? entry.full_description.filter(line => line.startsWith("AL-прогрессия:")).flatMap(line => line.slice("AL-прогрессия:".length).trim().split(" | ")) : [];
  if (place) {
    const places = links("Связанные места", place.related_locations);
    const factions = links("Фракции и силы", place.factions);
    const extra = links("Другие связи", entry.related.filter(name => !used.has(name)));
    const facts = entry.info_panels.filter(item => item && !["Статус","EN","Тип"].includes(item.label))
      .map(item => item.label === "Сеттинг" ? {label:"Мир",value:placeWorldName(item.value)} : item);
    const description = [...new Set([entry.summary,...entry.body].filter(Boolean))];
    const overview = `<section class="world-sheet place-overview">
      ${renderBestiariInfoGrid(facts)}
      ${description.map(text => `<p>${escapeHtml(text)}</p>`).join("")}
      ${places}${factions}${extra}
    </section>`;
    const list = values => {
      const lines = [...new Set(normalizeTextBlock(values))];
      return lines.length ? `<ul class="place-notes">${lines.map(text => `<li>${escapeHtml(text)}</li>`).join("")}</ul>` : "";
    };
    return renderGuideTabs("Разделы локации", [
      ["Обзор", overview],
      ["Угрозы", list(place.threats)],
      ["Приключения", list(place.campaign_refs)],
      ["Идеи для игры", list(entry.mechanics?.examples)],
    ]);
  }
  const sections = `
    ${links("Связанные места", locations)}
    ${links("Возможные союзники", faction.relationships?.allies_possible)}
    ${links("Противники", faction.relationships?.opposes)}
    ${renderNamedList("Цели и методы", faction.goals)}
    ${renderNamedList("Участники", faction.common_members)}
    ${renderNamedList("Возможности", (entry.mechanics?.short_rules || []).filter(line =>
      !(line.startsWith("Символика:") && entry.info_panels.some(x => x?.label === "Символ" && x.value)) &&
      !(line.startsWith("AL ранги:") && ranks.length)), false)}
    ${renderNamedList("Ранги Adventurers League", ranks, false)}
  `;
  const facts = entry.info_panels.filter(item => item && !["Статус", "EN", "Тип"].includes(item.label))
    .map(item => faction && item.label === "Мировоззрение" ? {...item, label:"Направленность"} : item);
  return `<section class="world-sheet">
    <p>${escapeHtml(entry.summary)}</p>
    ${renderBestiariInfoGrid(facts)}
    ${sections}
    ${links("Другие связи", entry.related.filter(name => !used.has(name)))}
  </section>`;
}

function renderRuleSheet(entry) {
  const condition = entry.condition_data;
  const mechanic = entry.mechanic_data;
  if (mechanic) {
    const links = (entry.related || []).map(name => {
      const match = BESTIARI_STATE.entries.find(e => (e.title === name || e.id === name) && canViewCodexEntry(e));
      const category = Object.keys(BESTIARI_CATEGORY_LABELS).find(key => BESTIARI_CATEGORY_LABELS[key] === name);
      if (!match && category) return `<button type="button" data-rule-category="${escapeHtml(category)}">${escapeHtml(name)}</button>`;
      return match ? `<button type="button" data-bestiari-related="${escapeHtml(match.id)}">${escapeHtml(match.title)}</button>`
        : `<button type="button" data-bestiari-related="${escapeHtml(name)}">Найти «${escapeHtml(name)}»</button>`;
    });
    const steps = normalizeTextBlock(entry.mechanics?.short_rules);
    const extra = [...new Set([...entry.body,...entry.full_description])].filter(t =>
      t !== entry.summary && !steps.includes(t) && !/^(Как работает|Игровой эффект|Для LSS|Для боя|Комментарий для GM):/.test(t));
    return `<section class="rule-sheet mechanic-guide">
      ${entry.summary && !steps.includes(entry.summary) ? `<p>${escapeHtml(entry.summary)}</p>` : ""}
      ${steps.length ? `<h4>Как работает</h4><ul>${steps.map(t => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
      ${links.length ? `<h4>Связанные правила</h4><div class="world-links">${links.join("")}</div>` : ""}
      ${renderNamedList("Для персонажа",mechanic.lss_use,false)}
      ${renderNamedList("В бою",mechanic.combat_use,false)}
      ${renderNamedList("Подробнее",extra,false)}
    </section>`;
  }
  const rules = normalizeTextBlock(entry.mechanics?.short_rules);
  const list = lines => `<ul>${lines.map(text => `<li>${escapeHtml(text)}</li>`).join("")}</ul>`;
  const shown = new Set([entry.summary, ...rules]);
  const hints = normalizeTextBlock(condition.counterplay);
  const prevention = hints.filter(line => /защит|сопротивлен|иммунитет|предотвращен/i.test(line));
  const responses = hints.filter(line => !prevention.includes(line));
  const examples = BESTIARI_STATE.role === "gm" ? normalizeTextBlock(entry.mechanics?.examples) : [];
  const other = [...new Set([...entry.body, ...entry.full_description])].filter(text =>
    !shown.has(text) && !/^(Как работает|Игровой эффект|Для LSS|Для боя|Комментарий для GM|Как снимать \/ обходить):/.test(text));
  return `<section class="rule-sheet mechanic-guide condition-guide">
    ${entry.summary ? `<p>${escapeHtml(entry.summary)}</p>` : ""}
    ${rules.length ? `<h4>Игровой эффект</h4>${list(rules)}` : ""}
    ${hints.length ? `<div class="condition-help">
      <h4>Как действовать</h4>
      <p>Условия снятия указаны в описании эффекта, который вызвал состояние.</p>
      ${responses.length ? list(responses) : ""}
      ${prevention.length ? `<strong>Защита и профилактика</strong>${list(prevention)}` : ""}
    </div>` : ""}
    ${examples.length ? renderBestiariDrawer("Мастеру",list(examples)) : ""}
    ${other.length ? renderBestiariDrawer("Подробнее", list(other)) : ""}
  </section>`;
}

function renderEntryDetail(entry) {
  if (!entry) {
    return `
      <div class="bestiari-ref-detail-empty">
        <div class="bestiari-ref-empty-icon">◇</div>
        <strong>Выбери запись</strong>
        <span>Карточка сущности откроется здесь: краткое описание, игровые данные, источники и связи.</span>
      </div>
    `;
  }

  const world = entry.location_data || entry.faction_data;
  const lore = entry.deity_data || entry.lore_data;
  const ruleSheet = lore ? renderLoreSheet(entry) : world ? renderWorldSheet(entry) : entry.condition_data || entry.mechanic_data ? renderRuleSheet(entry) : "";
  const badges = ruleSheet || entry.race_data || entry.class_data || entry.feat_data || entry.background_data || entry.item_data || entry.spell_data || entry.class_data || entry.race_data || entry.monster_data ? [] : [...new Set([getEntryCrLabel(entry), getEntryTypeLabel(entry), getEntryAlignmentLabel(entry)])]
    .filter(value => value && value !== "—" && value !== entry.subtitle && value !== BESTIARI_CATEGORY_LABELS[entry.category]);
  return `
    <div class="bestiari-ref-entry-shell">
      <section class="bestiari-ref-main-card">
        <div class="bestiari-ref-main-head">
          ${["locations","conditions","mechanics","feats","backgrounds","races","classes","monsters","gods","factions","lore"].includes(entry.category) && !getEntryPrimaryImage(entry) ? "" : renderEntryImage(entry)}
          <div class="bestiari-ref-main-copy">
            <div class="bestiari-ref-kicker">${escapeHtml(historicalEvent(entry) ? "Историческое событие" : BESTIARI_CATEGORY_LABELS[entry.category] || entry.category || "Codex")}</div>
            <h3>${entry.class_data ? ruleLabel(entry.title, escapeHtml) : escapeHtml(entry.title)}</h3>
            ${entry.subtitle && (!entry.deity_data || entry.deity_data.titles?.length) ? `<p class="muted">${escapeHtml(historicalEvent(entry) ? historyDate(historicalEvent(entry)) + " · " + historicalEvent(entry).kind : entry.lore_data ? loreTopic(entry) : entry.spell_data ? [spellLevel(entry.spell_data.level),entry.spell_data.school,entry.spell_data.ritual ? "Ритуал" : "",entry.spell_data.concentration ? "Концентрация" : ""].filter(Boolean).join(" · ") : entry.category === "monsters" && entry.statblock ? [entry.statblock.size,entry.statblock.type,entry.statblock.alignment].filter(Boolean).join(" · ") || entry.subtitle : entry.location_data ? [entry.location_data.location_type,entry.location_data.en_name].filter(Boolean).join(" · ") || entry.subtitle : entry.condition_data ? entry.condition_data.en_name || entry.subtitle : entry.mechanic_data ? ruleGroupLabel(entry) : entry.feat_data ? [entry.feat_data.source, entry.feat_data.ruleset === "5e14" ? "D&D 2014" : entry.feat_data.ruleset].filter(Boolean).join(" · ") || entry.subtitle : entry.item_data?.display_group || entry.subtitle)}</p>` : ""}
            <div class="bestiari-ref-main-badges">
              ${badges.map(value => `<span>${escapeHtml(value)}</span>`).join("")}
              ${entry.gm_only ? `<span>Только мастеру</span>` : ""}
              ${entry.player_visible === false ? `<span>Скрыто от игрока</span>` : ""}
            </div>
            ${ruleSheet || entry.race_data || entry.class_data || entry.feat_data || entry.background_data || entry.spell_data || entry.item_data ? "" : renderBestiariTags(entry.monster_data ? {...entry, tags: (entry.tags || []).filter(t =>
                !/^(monster|bestiary|cr-.*)$/i.test(t) && t !== entry.statblock?.type)} : entry, 8)}
          </div>
        </div>

        ${renderStatblock(entry)}
        ${renderBackgroundSection(entry)}
        ${ruleSheet || (entry.feat_data ? renderFeatSection(entry) : entry.spell_data ? renderSpellSection(entry) : entry.item_data ? renderItemSection(entry) : `
        ${entry.summary && !entry.background_data ? `<div class="bestiari-ref-summary-text">${escapeHtml(entry.summary)}</div>` : ""}
        ${entry.background_data || entry.class_data || entry.race_data ? "" : renderInfoPanels(entry)}
        ${entry.class_data || entry.category === "races" || entry.category === "backgrounds" ? "" : renderFullDescription(entry)}
        `)}
        ${renderMonsterRawStatblockFallback(entry)}
        ${renderMonsterSupplementalSections(entry)}
        ${renderMonsterReview(entry)}
        ${renderClassSection(entry)}
        ${renderRaceSection(entry)}
        ${entry.category === "classes" || entry.category === "races" || entry.category === "backgrounds" || entry.spell_data || entry.feat_data || ruleSheet ? "" : renderMechanics(entry)}
        ${world || lore || entry.mechanic_data ? "" : renderRelated(entry)}
        ${renderSideLootPanel(entry)}
        ${renderSideSourcesPanel(entry)}
      </section>
    </div>
  `;
}



function getBestiariModalScrollElement() {
  return document.querySelector("#cabinetModal .modal-content") ||
    document.querySelector("#cabinetModal") ||
    document.scrollingElement ||
    document.documentElement;
}

function captureBestiariScrollSnapshot() {
  const sidebar = document.querySelector(".bestiari-ref-sidebar");
  const detail = document.querySelector(".bestiari-ref-detail");
  const modalScroll = getBestiariModalScrollElement();

  return {
    sidebarTop: sidebar ? sidebar.scrollTop : BESTIARI_STATE.sidebarScrollTop || 0,
    detailTop: detail ? detail.scrollTop : BESTIARI_STATE.detailScrollTop || 0,
    modalTop: modalScroll ? modalScroll.scrollTop : BESTIARI_STATE.modalScrollTop || 0,
  };
}

function restoreBestiariScrollSnapshot(snapshot = {}) {
  requestAnimationFrame(() => {
    const sidebar = document.querySelector(".bestiari-ref-sidebar");
    const detail = document.querySelector(".bestiari-ref-detail");
    const modalScroll = getBestiariModalScrollElement();

    if (sidebar) sidebar.scrollTop = Number(snapshot.sidebarTop || 0);
    if (detail) detail.scrollTop = Number(snapshot.detailTop || 0);
    if (modalScroll) modalScroll.scrollTop = Number(snapshot.modalTop || 0);
  });
}

function rememberBestiariScrollPositions() {
  const snapshot = captureBestiariScrollSnapshot();
  BESTIARI_STATE.sidebarScrollTop = snapshot.sidebarTop;
  BESTIARI_STATE.detailScrollTop = snapshot.detailTop;
  BESTIARI_STATE.modalScrollTop = snapshot.modalTop;
  return snapshot;
}

function closeBestiariClassTableLightbox() {
  const active = document.querySelector(".bestiari-class-table-lightbox");
  if (active) active.remove();
  document.body.classList.remove("has-bestiari-table-fullscreen");
}

function openBestiariClassTableLightbox(card) {
  const tableScroll = card.querySelector(".bestiari-ref-class-table-scroll");
  if (!tableScroll) return;

  closeBestiariClassTableLightbox();

  const titleEl = card.querySelector(".bestiari-ref-class-table-title strong");
  const metaEl = card.querySelector(".bestiari-ref-class-table-actions small");
  const title = titleEl?.textContent?.trim() || "Таблица класса";
  const meta = metaEl?.textContent?.trim() || "";
  const clonedScroll = tableScroll.cloneNode(true);

  const overlay = document.createElement("div");
  overlay.className = "bestiari-class-table-lightbox";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
    <div class="bestiari-class-table-lightbox-panel" role="document">
      <div class="bestiari-class-table-lightbox-head">
        <div>
          <span>таблица класса</span>
          <strong>${escapeHtml(title)}</strong>
          ${meta ? `<small>${escapeHtml(meta)}</small>` : ""}
        </div>
        <button class="bestiari-class-table-lightbox-close" type="button" aria-label="Закрыть таблицу">×</button>
      </div>
      <div class="bestiari-class-table-lightbox-body"></div>
    </div>
  `;

  overlay.querySelector(".bestiari-class-table-lightbox-body")?.appendChild(clonedScroll);
  overlay.querySelector(".bestiari-class-table-lightbox-close")?.addEventListener("click", closeBestiariClassTableLightbox);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) closeBestiariClassTableLightbox();
  });

  document.body.appendChild(overlay);
  document.body.classList.add("has-bestiari-table-fullscreen");
}


function rememberBestiariFocusSnapshot() {
  const active = document.activeElement;
  if (!active || !active.id || !active.closest?.(".bestiari-ref-shell")) return null;
  const isTextControl = active.matches?.("input, textarea, select");
  if (!isTextControl) return null;
  return {
    id: active.id,
    value: typeof active.value === "string" ? active.value : "",
    selectionStart: typeof active.selectionStart === "number" ? active.selectionStart : null,
    selectionEnd: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
  };
}

function restoreBestiariFocusSnapshot(snapshot) {
  if (!snapshot?.id) return;
  requestAnimationFrame(() => {
    const el = document.getElementById(snapshot.id);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (typeof el.setSelectionRange === "function" && snapshot.selectionStart !== null) {
      try {
        const valueLength = String(el.value || "").length;
        const start = Math.min(snapshot.selectionStart, valueLength);
        const end = Math.min(snapshot.selectionEnd ?? start, valueLength);
        el.setSelectionRange(start, end);
      } catch (_) {}
    }
  });
}

// Keep the catalogue position independent of scroll changes inside the reader.
let readerOrigin = null;
const readerTrail = [];
function rememberReaderOrigin(id) {
  readerTrail.length = 0;
  const keys = ["category", "query", "loreTopic", "itemGroup", "itemRarity", ...Object.keys(monsterFields),
    ...Object.keys(placeFields), ...Object.keys(conditionFields), ...Object.keys(ruleFields), ...Object.keys(featFields), ...Object.keys(factionFields), ...Object.keys(godFields), ...Object.keys(spellFields), ...Object.keys(spellFlags)];
  const scroll = [];
  for (let node = document.querySelector(".bestiari-ref-sidebar"); node; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight) scroll.push([node, node.scrollTop]);
  }
  readerOrigin = {
    filters: Object.fromEntries(keys.map(key => [key, BESTIARI_STATE[key]])),
    id, scroll, snapshot: captureBestiariScrollSnapshot()
  };
}

function openCatalogReader() {
  const shell = document.querySelector(".bestiari-ref-shell");
  if (!shell) return;
  BESTIARI_STATE.detailOpen = true;
  shell.classList.add("catalog-reading");
  shell.querySelector(".bestiari-ref-layout").classList.add("is-reading");
  shell.querySelector(".bestiari-ref-detail").scrollTop = 0;
  const back = getEl("bestiariBackToList");
  back.focus({preventScroll:true});
  shell.scrollIntoView({block:"start", behavior:"instant"});
}

function returnToCatalog() {
  const origin = readerOrigin;
  readerOrigin = null;
  readerTrail.length = 0;
  BESTIARI_STATE.detailOpen = false;
  if (origin) Object.assign(BESTIARI_STATE, origin.filters, {selectedId: origin.id});
  renderCodex();
  if (origin) restoreBestiariScrollSnapshot(origin.snapshot);
  requestAnimationFrame(() => {
    const row = document.querySelector(".bestiari-ref-row.active");
    row?.focus({preventScroll:true});
    if (origin) {
      for (const [node, top] of origin.scroll) if (node.isConnected) node.scrollTop = top;
    } else row?.scrollIntoView({block:"nearest"});
  });
}

function bindActions(entries) {
  getEl("spellFilterToggle")?.addEventListener("click", event => {
    const button = event.currentTarget;
    BESTIARI_STATE.spellFiltersOpen = !BESTIARI_STATE.spellFiltersOpen;
    button.setAttribute("aria-expanded", String(BESTIARI_STATE.spellFiltersOpen));
    button.querySelector("span").textContent = BESTIARI_STATE.spellFiltersOpen ? "▴" : "▾";
  });
  document.querySelectorAll("[data-stat-group]").forEach(button => {
    button.addEventListener("click", () => {
      const root = button.closest(".bestiari-ref-statblock-drawer");
      root.querySelectorAll("[data-stat-group]").forEach(tab => tab.setAttribute("aria-pressed", String(tab === button)));
      root.querySelectorAll(".monster-panel").forEach((panel,i) => { panel.hidden = i !== Number(button.dataset.statGroup); });
    });
  });
  for (const id of ["monsterReset","spellReset","godReset","factionReset","featReset","ruleReset","conditionReset","placeReset"]) getEl(id)?.addEventListener("click", () => {
    clearCatalogFilters();
    BESTIARI_STATE.query = BESTIARI_STATE.selectedId = "";
    renderCodex();
    getEl(id)?.focus({preventScroll:true});
  });
  for (const [id,key] of [["historyOrder","historyOrder"],["loreTopic","loreTopic"],["itemGroupFilter","itemGroup"],["itemRarityFilter","itemRarity"],["itemLayout","itemList"],["monsterLayout","monsterList"],["spellLayout","spellList"],["godLayout","godList"],["factionLayout","factionList"],...Object.keys({...placeFields,...conditionFields,...ruleFields,...featFields,...factionFields,...godFields,...monsterFields,...spellFields,...spellFlags}).map(key => [key,key])]) {
    const toggle = key === "itemList" || key === "monsterList" || key === "spellList" || key === "godList" || key === "factionList";
    getEl(id)?.addEventListener(toggle ? "click" : "change", event => {
      BESTIARI_STATE[key] = toggle ? !BESTIARI_STATE[key] : event.target.type === "checkbox" ? event.target.checked : event.target.value;
      if (!toggle) BESTIARI_STATE.selectedId = "";
      renderCodex();
      getEl(id)?.focus({ preventScroll:true });
    });
  }
  function goToPage(index) {
    const first = entries[Number(index) * BESTIARI_PAGE_SIZE];
    if (!first) return;
    BESTIARI_STATE.selectedId = first.id;
    BESTIARI_STATE.detailOpen = false;
    BESTIARI_STATE.showFullDescription = false;
    renderCodex();
    getEl("catalogPage")?.focus({ preventScroll: true });
    document.querySelector(".catalog-pages")?.scrollIntoView({ block: "nearest" });
  }
  getEl("catalogPage")?.addEventListener("change", event => goToPage(event.target.value));
  document.querySelectorAll("[data-catalog-page]").forEach(button => {
    button.addEventListener("click", () => goToPage(button.dataset.catalogPage));
  });
  getEl("catalogOrder")?.addEventListener("change", event => {
    BESTIARI_STATE.catalogOrder = event.target.value;
    BESTIARI_STATE.selectedId = "";
    renderCodex();
    getEl("catalogOrder")?.focus({preventScroll:true});
  });
  getEl("catalogLoadAll")?.addEventListener("click", event => {
    event.currentTarget.disabled = true;
    event.currentTarget.textContent = "Загрузка…";
    loadAllBestiariSeedCategories({renderWhenDone:true});
  });
  const searchInput = getEl("bestiariSearchInput");
  if (searchInput && searchInput.dataset.boundBestiariSearch !== "1") {
    searchInput.dataset.boundBestiariSearch = "1";
    searchInput.addEventListener("input", () => {
      BESTIARI_STATE.detailOpen = false;
      BESTIARI_STATE.explicitCatalogChoice = false;
      BESTIARI_STATE.query = searchInput.value || "";
      BESTIARI_STATE.selectedId = "";
      if (BESTIARI_STATE.searchRenderTimer) window.clearTimeout(BESTIARI_STATE.searchRenderTimer);
      BESTIARI_STATE.searchRenderTimer = window.setTimeout(async () => {
        BESTIARI_STATE.searchRenderTimer = null;
        renderCodex({ preserveScroll: true, preserveFocus: true });
        await ensureBestiariSeedsForCurrentView({ renderWhenDone: true });
      }, BESTIARI_SEARCH_RENDER_DELAY_MS);
    });
  }

  const newBtn = getEl("bestiariNewEntryBtn");
  if (newBtn && newBtn.dataset.boundBestiariNew !== "1") {
    newBtn.dataset.boundBestiariNew = "1";
    newBtn.addEventListener("click", () => {
      openEditor("create");
      renderCodex();
    });
  }

  const importBtn = getEl("bestiariImportBtn");
  if (importBtn && importBtn.dataset.boundBestiariImport !== "1") {
    importBtn.dataset.boundBestiariImport = "1";
    importBtn.addEventListener("click", () => {
      BESTIARI_STATE.importOpen = !BESTIARI_STATE.importOpen;
      renderCodex();
    });
  }

  const exportBtn = getEl("bestiariExportBtn");
  if (exportBtn && exportBtn.dataset.boundBestiariExport !== "1") {
    exportBtn.dataset.boundBestiariExport = "1";
    exportBtn.addEventListener("click", () => exportJson());
  }

  const applyImportBtn = getEl("bestiariApplyImportBtn");
  if (applyImportBtn && applyImportBtn.dataset.boundBestiariApplyImport !== "1") {
    applyImportBtn.dataset.boundBestiariApplyImport = "1";
    applyImportBtn.addEventListener("click", async () => {
      const raw = getEl("bestiariImportTextarea")?.value || "";
      await applyImportJson(raw);
    });
  }

  const closeImportBtn = getEl("bestiariCloseImportBtn");
  if (closeImportBtn && closeImportBtn.dataset.boundBestiariCloseImport !== "1") {
    closeImportBtn.dataset.boundBestiariCloseImport = "1";
    closeImportBtn.addEventListener("click", () => {
      BESTIARI_STATE.importOpen = false;
      renderCodex();
    });
  }

  const saveDraftBtn = getEl("bestiariSaveDraftBtn");
  if (saveDraftBtn && saveDraftBtn.dataset.boundBestiariSave !== "1") {
    saveDraftBtn.dataset.boundBestiariSave = "1";
    saveDraftBtn.addEventListener("click", () => saveDraft());
  }

  const cancelDraftBtn = getEl("bestiariCancelDraftBtn");
  if (cancelDraftBtn && cancelDraftBtn.dataset.boundBestiariCancel !== "1") {
    cancelDraftBtn.dataset.boundBestiariCancel = "1";
    cancelDraftBtn.addEventListener("click", () => {
      closeEditor();
      renderCodex();
    });
  }

  async function selectCategory(key) {
    BESTIARI_STATE.detailOpen = false;
    BESTIARI_STATE.category = key;
    clearCatalogFilters();
    BESTIARI_STATE.showFullDescription = false;
    BESTIARI_STATE.selectedId = getVisibleEntries()[0]?.id || "";
    renderCodex();
    await ensureBestiariSeedsForCurrentView({ renderWhenDone: true });
    if (BESTIARI_STATE.category !== key || BESTIARI_STATE.detailOpen) return;
    if (["locations","conditions","mechanics","feats","items","monsters","spells","gods","factions","lore","events"].includes(key) && !BESTIARI_STATE.query) BESTIARI_STATE.selectedId = "";
    renderCodex({ preserveScroll: true });
  }
  document.querySelectorAll("[data-rule-category]").forEach(btn => {
    btn.onclick = () => {
      BESTIARI_STATE.query = "";
      readerOrigin = null;
      readerTrail.length = 0;
      selectCategory(btn.dataset.ruleCategory);
    };
  });
  getEl("bestiariCategoryPicker")?.addEventListener("change", event => selectCategory(event.target.value));
  document.querySelectorAll("[data-bestiari-category]").forEach(btn => {
    btn.addEventListener("click", () => selectCategory(btn.dataset.bestiariCategory));
  });

  document.querySelectorAll("[data-bestiari-load-category]").forEach((btn) => {
    if (btn.dataset.boundBestiariLoadCategory === "1") return;
    btn.dataset.boundBestiariLoadCategory = "1";
    btn.addEventListener("click", async () => {
      const category = btn.dataset.bestiariLoadCategory || BESTIARI_STATE.category || "all";
      BESTIARI_STATE.category = category;
      renderCodex({ preserveScroll: true });
      await loadBestiariSeedCategory(category, { renderWhenDone: true });
      BESTIARI_STATE.selectedId = getVisibleEntries()[0]?.id || BESTIARI_STATE.selectedId || "";
      renderCodex({ preserveScroll: true });
    });
  });

  getEl("readerPrevious")?.addEventListener("click", () => {
    const previous = readerTrail.pop();
    if (!previous) return;
    BESTIARI_STATE.category = previous.category;
    BESTIARI_STATE.selectedId = previous.id;
    BESTIARI_STATE.showFullDescription = false;
    renderCodex();
    openCatalogReader();
  });
  getEl("bestiariBackToList")?.addEventListener("click", returnToCatalog);
  getEl("catalogExpand")?.addEventListener("click", () => {
    rememberReaderOrigin(BESTIARI_STATE.selectedId);
    openCatalogReader();
  });
  document.querySelectorAll("[data-bestiari-entry]").forEach(btn => {
    btn.addEventListener("click", () => {
      const narrow = window.matchMedia("(max-width:1180px)").matches;
      BESTIARI_STATE.explicitCatalogChoice = true;
      BESTIARI_STATE.selectedId = btn.dataset.bestiariEntry;
      BESTIARI_STATE.showFullDescription = false;
      if (narrow) rememberReaderOrigin(BESTIARI_STATE.selectedId);
      BESTIARI_STATE.detailOpen = narrow;
      renderCodex({preserveScroll: !narrow});
      requestAnimationFrame(() => {
        if (narrow) openCatalogReader();
        else {
          const detail = document.querySelector(".bestiari-ref-detail");
          if (detail) {
            detail.scrollTop = 0;
            if (detail.getBoundingClientRect().top < 0) detail.scrollIntoView({block:"start"});
          }
        }
      });
    });
  });

  const selected = getSelectedEntry();

  const editBtn = getEl("bestiariEditEntryBtn");
  if (editBtn && editBtn.dataset.boundBestiariEdit !== "1") {
    editBtn.dataset.boundBestiariEdit = "1";
    editBtn.addEventListener("click", () => {
      if (!selected) return;
      openEditor("edit", selected);
      renderCodex();
    });
  }

  const deleteBtn = getEl("bestiariDeleteEntryBtn");
  if (deleteBtn && deleteBtn.dataset.boundBestiariDelete !== "1") {
    deleteBtn.dataset.boundBestiariDelete = "1";
    deleteBtn.addEventListener("click", () => {
      if (!selected) return;
      deleteEntry(selected.id);
    });
  }

  const toggleDescriptionBtn = getEl("bestiariToggleDescriptionBtn");
  if (toggleDescriptionBtn && toggleDescriptionBtn.dataset.boundBestiariToggleDescription !== "1") {
    toggleDescriptionBtn.dataset.boundBestiariToggleDescription = "1";
    toggleDescriptionBtn.addEventListener("click", () => {
      BESTIARI_STATE.showFullDescription = !BESTIARI_STATE.showFullDescription;
      renderCodex({ preserveScroll: true });
    });
  }

  const levelChoice = document.querySelector("[data-level-choice]");
  if (levelChoice) {
    const guide = levelChoice.closest(".class-guide");
    const picker = guide.querySelector("[data-subclass-picker]");
    const data = getSelectedEntry(entries)?.class_data;
    const paths = data?.subclasses_round1 || data?.subclasses || [];
    const path = picker?.cloneNode(true);
    function refreshLevel() {
      guide.querySelectorAll("[data-level-panel]").forEach(panel => {
        panel.hidden = panel.dataset.levelPanel !== levelChoice.value;
        if (panel.hidden) return;
        const level = Number(panel.dataset.classLevel);
        const selected = path?.value ? paths[Number(path.value)] : null;
        const traits = selected ? subclassGains(selected, level) : [];
        panel.querySelectorAll("[data-path-placeholder]").forEach(el => el.hidden = traits.length > 0);
        panel.querySelector("[data-path-rewards]").innerHTML = traits.length ?
          `<h4>${escapeHtml(getSubclassName(selected))}</h4>${renderSubclassGains(traits)}` : "";
      });
    }
    if (path) {
      path.removeAttribute("data-subclass-picker");
      path.setAttribute("data-level-path","");
      path.prepend(new Option("Без подкласса", ""));
      path.value = "";
      guide.querySelector("[data-path-slot]").append(path);
      path.onchange = () => {
        if (path.value) {
          picker.value = path.value;
          picker.dispatchEvent(new Event("change"));
        } else refreshLevel();
      };
      picker.addEventListener("change", () => { path.value = picker.value; refreshLevel(); });
    }
    levelChoice.onchange = refreshLevel;
    guide.querySelectorAll("[data-next-level]").forEach(btn => btn.onclick = () => {
      levelChoice.value = btn.dataset.nextLevel;
      refreshLevel();
      levelChoice.focus({preventScroll:true});
      levelChoice.scrollIntoView({block:"center"});
    });
  }
  document.querySelectorAll(".class-switch").forEach(nav => {
    nav.onclick = event => {
      const button = event.target.closest("[data-class-page]");
      if (!button) return;
      nav.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === button)));
      nav.parentElement.querySelectorAll("[data-class-content]").forEach(panel => {
        panel.hidden = panel.dataset.classContent !== button.dataset.classPage;
      });
    };
  });

  document.querySelectorAll("[data-subclass-picker]").forEach(picker => {
    picker.onchange = () => {
      picker.closest("[data-class-subclasses-root]").querySelectorAll("[data-class-subclass-detail]").forEach(detail => {
        detail.hidden = detail.dataset.classSubclassIndex !== picker.value;
      });
    };
  });

  document.querySelectorAll("[data-class-table-tab]").forEach((btn) => {
    if (btn.dataset.boundClassTableTab === "1") return;
    btn.dataset.boundClassTableTab = "1";
    btn.addEventListener("click", () => {
      const root = btn.closest("[data-class-table-tabs-root]");
      const tableKey = btn.dataset.classTableTab || "";
      if (!root || !tableKey) return;

      root.querySelectorAll("[data-class-table-tab]").forEach((item) => {
        item.classList.toggle("is-active", item === btn);
      });

      root.querySelectorAll("[data-class-table-panel]").forEach((panel) => {
        const isActive = panel.dataset.classTablePanel === tableKey;
        panel.classList.toggle("is-active", isActive);
        panel.hidden = !isActive;
      });
    });
  });

  document.querySelectorAll("[data-class-table-fullscreen]").forEach((btn) => {
    if (btn.dataset.boundClassTableFullscreen === "1") return;
    btn.dataset.boundClassTableFullscreen = "1";
    btn.addEventListener("click", () => {
      const card = btn.closest(".bestiari-ref-class-table-card");
      if (!card) return;
      openBestiariClassTableLightbox(card);
    });
  });

  if (document.body.dataset.boundBestiariTableFullscreenEsc !== "1") {
    document.body.dataset.boundBestiariTableFullscreenEsc = "1";
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      closeBestiariClassTableLightbox();
    });
  }

  document.querySelectorAll("[data-race-variant-toggle]").forEach((btn) => {
    if (btn.dataset.boundRaceVariantToggle === "1") return;
    btn.dataset.boundRaceVariantToggle = "1";
    btn.addEventListener("click", () => {
      const card = btn.closest(".bestiari-ref-race-variant-card");
      const grid = btn.closest(".bestiari-ref-race-variant-grid");
      const detail = card?.querySelector("[data-race-variant-detail]");
      if (!card || !detail) return;

      const shouldOpen = detail.hidden;
      grid?.querySelectorAll(".bestiari-ref-race-variant-card").forEach((item) => {
        const itemDetail = item.querySelector("[data-race-variant-detail]");
        const itemButton = item.querySelector("[data-race-variant-toggle]");
        if (item !== card && itemDetail) {
          item.classList.remove("is-active");
          itemDetail.hidden = true;
          itemButton?.setAttribute("aria-expanded", "false");
        }
      });

      card.classList.toggle("is-active", shouldOpen);
      detail.hidden = !shouldOpen;
      btn.setAttribute("aria-expanded", String(shouldOpen));
    });
  });

  document.querySelectorAll("[data-bestiari-related]").forEach((btn) => {
    if (btn.dataset.boundBestiariRelated === "1") return;
    btn.dataset.boundBestiariRelated = "1";
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.bestiariRelated || "";
      const target = BESTIARI_STATE.entries.find(entry =>
        (entry.id === targetId || entry.title === targetId) && canViewCodexEntry(entry));
      if (target && !BESTIARI_STATE.detailOpen) rememberReaderOrigin(BESTIARI_STATE.selectedId);
      if (target && BESTIARI_STATE.selectedId !== target.id) {
        readerTrail.push({id: BESTIARI_STATE.selectedId, category: BESTIARI_STATE.category});
      }
      if (!target) { readerOrigin = null; readerTrail.length = 0; }
      BESTIARI_STATE.detailOpen = Boolean(target);
      clearCatalogFilters();
      BESTIARI_STATE.category = target?.category || "all";
      BESTIARI_STATE.query = target ? "" : targetId;
      if (target) BESTIARI_STATE.selectedId = target.id;
      BESTIARI_STATE.showFullDescription = false;
      renderCodex();
      if (!target) ensureBestiariSeedsForCurrentView({ renderWhenDone: true });
      if (target) openCatalogReader();
      else document.querySelector(".bestiari-ref-sidebar")?.scrollIntoView({block:"start"});
    });
  });
}

// Загрузка и объединение подготовленных справочных данных; не запускает парсеры источников в браузере.
export async function loadCodex() {
  BESTIARI_STATE.role = getCurrentRole();

  if (BESTIARI_STATE.loaded && Array.isArray(BESTIARI_STATE.entries) && BESTIARI_STATE.entries.length) {
    return BESTIARI_STATE;
  }

  if (BESTIARI_STATE.loadingPromise) {
    return BESTIARI_STATE.loadingPromise;
  }

  BESTIARI_STATE.loadingPromise = (async () => {
    const defaultEntries = BESTIARI_DEFAULT_ENTRIES.map(normalizeEntry);
    const localEntriesRaw = loadLocalEntries();
    const localEntries = Array.isArray(localEntriesRaw) && localEntriesRaw.length
      ? localEntriesRaw.map(normalizeEntry)
      : [];
    BESTIARI_STATE.entries = mergeEntryLists(
      defaultEntries,
      localEntries
    );

    BESTIARI_STATE.source = localEntries.length ? "local + seed + lazy" : "seed + lazy";

    // Не пишем весь внешний справочник обратно в localStorage при каждой загрузке.
    // Это раньше могло давать лишний фриз на холодном старте энциклопедии.
    BESTIARI_STATE.loaded = true;
    BESTIARI_STATE.selectedId = BESTIARI_STATE.selectedId || BESTIARI_STATE.entries[0]?.id || "";

    // Лёгкий прогрев: классы/расы/происхождения догружаются фоном.
    // Монстры/предметы/заклинания не грузятся до открытия раздела или поиска.
    queueInitialBestiariSeedWarmup();
    return BESTIARI_STATE;
  })();

  try {
    return await BESTIARI_STATE.loadingPromise;
  } finally {
    BESTIARI_STATE.loadingPromise = null;
  }
}

// Отображение справочника и фильтров; наличие записи в справочнике ещё не означает применение её механики.
export function renderCodex(options = {}) {
  const container = getEl("cabinet-bestiari") || getEl("cabinet-codex");
  if (!container) return;

  const preserveScroll = options && options.preserveScroll === true;
  const preserveFocus = options && options.preserveFocus === true;
  const scrollSnapshot = preserveScroll ? rememberBestiariScrollPositions() : null;
  const focusSnapshot = preserveFocus ? rememberBestiariFocusSnapshot() : null;

  const entries = getVisibleEntries();
  const selected = getSelectedEntry(entries);
  if (selected) BESTIARI_STATE.selectedId = selected.id;

  const visibleCount = entries.length;
  const page = Math.max(0, Math.floor(entries.indexOf(selected) / BESTIARI_PAGE_SIZE));
  const start = page * BESTIARI_PAGE_SIZE;
  const pages = Math.ceil(visibleCount / BESTIARI_PAGE_SIZE);
  const partial = !isBestiariSeedCategoryLoaded(BESTIARI_STATE.category);
  const pending = isBestiariSeedCategoryLoading(BESTIARI_STATE.category);

  container.innerHTML = `
    <div class="bestiari-ref-shell ${selected && BESTIARI_STATE.detailOpen ? "catalog-reading" : ""}" data-cabinet-anchor="top">
      <section class="bestiari-ref-topbar">
        <div class="bestiari-ref-title-block">
          <h3 class="cab-title">Энциклопедия</h3>
        </div>
        <label class="bestiari-ref-global-search">
          <span>⌕</span>
          <input id="bestiariSearchInput" type="search" aria-label="Поиск по энциклопедии" value="${escapeHtml(BESTIARI_STATE.query)}" placeholder="Поиск по энциклопедии">
        </label>
      </section>

      <section class="bestiari-ref-category-bar" data-cabinet-anchor="filters">
        ${renderCategoryButtons(BESTIARI_STATE.entries.filter(canViewCodexEntry))}
      </section>

      <section class="bestiari-ref-layout ${BESTIARI_STATE.category === "items" ? "catalog-items" : BESTIARI_STATE.category === "monsters" ? "catalog-items catalog-monsters" : BESTIARI_STATE.category === "spells" ? "catalog-items catalog-spells" : BESTIARI_STATE.category === "factions" ? "catalog-items catalog-factions" : BESTIARI_STATE.category === "gods" ? "catalog-items catalog-gods" : ["events","lore"].includes(BESTIARI_STATE.category) ? "catalog-lore" : ""} ${selected && BESTIARI_STATE.detailOpen ? "is-reading" : ""}" data-cabinet-anchor="list">
        <aside class="bestiari-ref-sidebar">
          ${BESTIARI_STATE.category === "locations" ? renderPlaceFilters() : ["conditions","mechanics"].includes(BESTIARI_STATE.category) ? renderRuleFilters(BESTIARI_STATE.category) : BESTIARI_STATE.category === "feats" ? renderFeatFilters() : BESTIARI_STATE.category === "items" ? renderItemFilters() : BESTIARI_STATE.category === "monsters" ? renderMonsterFilters() : BESTIARI_STATE.category === "spells" ? renderSpellFilters() : BESTIARI_STATE.category === "gods" ? renderGroupFilters("gods","god",godFields) : BESTIARI_STATE.category === "factions" ? renderGroupFilters("factions","faction",factionFields) : BESTIARI_STATE.category === "lore" ? renderLoreTopics() : BESTIARI_STATE.category === "events" ? renderHistoryOrder() : ""}
          ${BESTIARI_STATE.category === "all" ? `<div class="catalog-order">
            <select id="catalogOrder" aria-label="Порядок записей">
              <option value="mixed">${BESTIARI_STATE.query.trim() ? "По совпадению" : "Разные разделы"}</option>
              <option value="alpha" ${BESTIARI_STATE.catalogOrder === "alpha" ? "selected" : ""}>По алфавиту</option>
            </select>
            ${partial ? `<button type="button" id="catalogLoadAll" ${pending ? "disabled" : ""}>${pending ? "Загрузка…" : "Загрузить всё"}</button>` : ""}
          </div>` : ""}
          <div class="catalog-pages">
            <div class="catalog-total">${escapeHtml(BESTIARI_CATEGORY_LABELS[BESTIARI_STATE.category])} · ${BESTIARI_STATE.query ? "Найдено" : partial ? "Загружено" : "Всего"} ${visibleCount}${pending ? "…" : ""}</div>
            ${pages > 1 ? `<nav aria-label="Страницы каталога">
              <button type="button" data-catalog-page="${page - 1}" aria-label="Предыдущая страница" ${page ? "" : "disabled"}>‹</button>
              <select id="catalogPage" aria-label="Диапазон записей">
                ${Array.from({ length: pages }, (_, i) => `<option value="${i}" ${i === page ? "selected" : ""}>${i * BESTIARI_PAGE_SIZE + 1}–${Math.min(visibleCount, (i + 1) * BESTIARI_PAGE_SIZE)}</option>`).join("")}
              </select>
              <button type="button" data-catalog-page="${page + 1}" aria-label="Следующая страница" ${page + 1 < pages ? "" : "disabled"}>›</button>
            </nav>` : ""}
          </div>
          ${renderEntryList(entries, selected, start)}
        </aside>
        <main class="bestiari-ref-detail" data-cabinet-anchor="details">
          ${selected ? `<div class="catalog-reader-bar">
            <button type="button" id="bestiariBackToList">← К списку</button>
            ${readerTrail.length && BESTIARI_STATE.detailOpen ? `<button id="readerPrevious" type="button">← Назад</button>` : ""}
            <span>${escapeHtml(selected.title)}</span>
            <button type="button" id="catalogExpand">⛶ Развернуть</button>
          </div>` : ""}
          ${renderEntryDetail(selected)}
        </main>
      </section>
    </div>
  `;

  bindActions(entries);
  if (scrollSnapshot) restoreBestiariScrollSnapshot(scrollSnapshot);
  if (focusSnapshot) restoreBestiariFocusSnapshot(focusSnapshot);
}


export function getCodexState() {
  return BESTIARI_STATE;
}
