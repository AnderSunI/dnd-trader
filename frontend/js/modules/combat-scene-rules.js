//
// Round27–28 — чистый движок правил сцены:
// - расстояние между существами с учётом размера токена;
// - досягаемость ближней атаки;
// - нормальная и максимальная дальность;
// - линия видимости / линия эффекта;
// - половинное, три четверти и полное укрытие;
// - единый контракт объяснений для UI и журнала;
// - освещение, источники света, магическая тьма и персональная видимость;
// - darkvision, blindsight, truesight и tremorsense;
// - геометрическая маска обзора для затемнения карты.
// - загрузка справочника механик из mechanics_bestiari_preview.json.
//
// ВАЖНО:
// Этот модуль не рисует интерфейс и не меняет состояние боя. Он только
// получает сцену, атакующего, цель и действие, после чего возвращает
// детальный и объяснимый результат. Поэтому один и тот же расчёт сможет
// использовать карта, Combat UI, Master Room, backend и будущий AI.

export const COMBAT_SCENE_RULES_VERSION = "combat-scene-rules-v20-light-vision-live";

export const DEFAULT_MECHANICS_DATASET_URL = "/static/data/mechanics_bestiari_preview.json";

const EPSILON = 0.000001;
const FEET_PER_METER = 3.28084;
const DEFAULT_GRID_SIZE_FT = 5;
const DEFAULT_NORMAL_VISION_FT = 300;

export const LIGHT_LEVELS = {
  bright: {
    key: "bright",
    label: "Яркий свет",
    lightlyObscured: false,
    heavilyObscured: false,
  },
  dim: {
    key: "dim",
    label: "Тусклый свет",
    lightlyObscured: true,
    heavilyObscured: false,
  },
  darkness: {
    key: "darkness",
    label: "Темнота",
    lightlyObscured: false,
    heavilyObscured: true,
  },
  magical_darkness: {
    key: "magical_darkness",
    label: "Магическая тьма",
    lightlyObscured: false,
    heavilyObscured: true,
  },
};

const SIZE_PROFILES = {
  tiny: {
    key: "tiny",
    label: "Крошечный",
    footprintCells: 1,
    footprintFt: 5,
    heightFt: 2.5,
  },
  small: {
    key: "small",
    label: "Маленький",
    footprintCells: 1,
    footprintFt: 5,
    heightFt: 5,
  },
  medium: {
    key: "medium",
    label: "Средний",
    footprintCells: 1,
    footprintFt: 5,
    heightFt: 5,
  },
  large: {
    key: "large",
    label: "Большой",
    footprintCells: 2,
    footprintFt: 10,
    heightFt: 10,
  },
  huge: {
    key: "huge",
    label: "Огромный",
    footprintCells: 3,
    footprintFt: 15,
    heightFt: 15,
  },
  gargantuan: {
    key: "gargantuan",
    label: "Исполинский",
    footprintCells: 4,
    footprintFt: 20,
    heightFt: 20,
  },
};

export const COVER_RULES = {
  none: {
    key: "none",
    label: "Без укрытия",
    acBonus: 0,
    dexSaveBonus: 0,
    blocksTargeting: false,
    glossaryKey: "cover",
  },
  half: {
    key: "half",
    label: "Половинное укрытие",
    acBonus: 2,
    dexSaveBonus: 2,
    blocksTargeting: false,
    glossaryKey: "cover",
  },
  three_quarters: {
    key: "three_quarters",
    label: "Укрытие на три четверти",
    acBonus: 5,
    dexSaveBonus: 5,
    blocksTargeting: false,
    glossaryKey: "cover",
  },
  full: {
    key: "full",
    label: "Полное укрытие",
    acBonus: 0,
    dexSaveBonus: 0,
    blocksTargeting: true,
    glossaryKey: "cover",
  },
};

// Эти короткие записи работают как страховка, если JSON со справочником
// временно не загрузился. Основным источником всё равно остаётся
// mechanics_bestiari_preview.json, чтобы одинаковые определения использовались
// в LSS, Бестиарии, Master Room и остальных модулях.
export const COMBAT_MECHANICS_FALLBACK = {
  "advantage-disadvantage": {
    key: "advantage-disadvantage",
    title: "Преимущество и помеха",
    short: "При преимуществе бросаются два d20 и берётся больший результат; при помехе — меньший. Преимущество и помеха взаимно отменяются.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Бросок d20"],
  },
  cover: {
    key: "cover",
    title: "Укрытие",
    short: "Половинное укрытие даёт +2 к КД и спасброскам Ловкости, укрытие на три четверти — +5, полное укрытие не позволяет выбрать цель напрямую.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Класс Доспеха", "Спасбросок"],
  },
  "attack-roll": {
    key: "attack-roll",
    title: "Бросок атаки",
    short: "Бросок d20 с бонусом атаки сравнивается с итоговой КД цели. Если результат не меньше КД, атака попадает.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Класс Доспеха", "Преимущество и помеха"],
  },
  "line-of-sight": {
    key: "line-of-sight",
    title: "Линия видимости",
    short: "Атакующий должен видеть хотя бы часть цели. Непрозрачная стена или полностью закрывающий объект прерывает линию видимости.",
    source: "Правила сцены D&D Trader на основе D&D 5e",
    related: ["Укрытие", "Освещение и видимость"],
  },
  "line-of-effect": {
    key: "line-of-effect",
    title: "Линия эффекта",
    short: "Между источником и целью не должно быть преграды, полностью блокирующей снаряд или эффект. Видеть цель иногда недостаточно.",
    source: "Правила сцены D&D Trader на основе D&D 5e",
    related: ["Линия видимости", "Укрытие"],
  },
  reach: {
    key: "reach",
    title: "Досягаемость",
    short: "Максимальное расстояние для ближней атаки. Обычно это 5 футов, но крупные существа и оружие с досягаемостью могут атаковать дальше.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Бросок атаки", "Атака по возможности"],
  },
  range: {
    key: "range",
    title: "Дальность",
    short: "Нормальная дальность разрешает обычную дальнюю атаку. Атака дальше нормальной, но не дальше максимальной дальности совершается с помехой.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Преимущество и помеха", "Бросок атаки"],
  },
  "long-range": {
    key: "long-range",
    title: "Дальняя дистанция",
    short: "Цель находится дальше нормальной дальности оружия, поэтому бросок дальней атаки совершается с помехой. За максимальной дальностью атака невозможна.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Дальность", "Преимущество и помеха"],
  },
  "prone-distance": {
    key: "prone-distance",
    title: "Атака по лежащей цели",
    short: "Атака по лежащей цели получает преимущество, если атакующий находится в пределах 5 футов; с большей дистанции атака получает помеху.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Преимущество и помеха", "Сбит с ног"],
  },
  "ranged-threat": {
    key: "ranged-threat",
    title: "Дальняя атака в ближнем бою",
    short: "Дальняя атака получает помеху, если в пределах 5 футов находится дееспособный враждебный противник, который видит атакующего.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Преимущество и помеха", "Линия видимости"],
  },
  lighting: {
    key: "lighting",
    title: "Освещение",
    short: "Яркий свет позволяет видеть обычно. Тусклый свет считается слабой видимостью. Темнота считается сильным перекрытием обзора для обычного зрения.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Линия видимости", "Тёмное зрение"],
  },
  darkvision: {
    key: "darkvision",
    title: "Тёмное зрение",
    short: "В пределах своей дальности тёмное зрение позволяет воспринимать темноту как тусклый свет, а тусклый свет — как яркий. В обычной темноте цвета не различаются.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Освещение", "Темнота"],
  },
  blindsight: {
    key: "blindsight",
    title: "Слепое зрение",
    short: "Существо воспринимает окружение в указанном радиусе без обычного зрения. Сплошная стена и полное укрытие всё равно остаются преградой.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Невидимость", "Линия эффекта"],
  },
  truesight: {
    key: "truesight",
    title: "Истинное зрение",
    short: "В пределах дальности существо видит в обычной и магической тьме, замечает невидимых существ и распознаёт многие зрительные иллюзии. Сквозь стены оно не видит.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Невидимость", "Магическая тьма"],
  },
  "heavily-obscured": {
    key: "heavily-obscured",
    title: "Сильно заслонённая область",
    short: "В темноте, плотном тумане или за непрозрачным перекрытием обычное зрение не позволяет видеть цель.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Освещение", "Линия видимости"],
  },
  invisible: {
    key: "invisible",
    title: "Невидимость",
    short: "Невидимую цель нельзя увидеть обычным зрением. Если её положение известно, атаки по ней обычно совершаются с помехой; некоторые особые чувства обходят это ограничение.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Преимущество и помеха", "Слепое зрение"],
  },
  tremorsense: {
    key: "tremorsense",
    title: "Чувство вибрации",
    short: "Существо обнаруживает источник вибрации в пределах указанного радиуса, если оба соприкасаются с одной поверхностью. Это обнаружение не всегда считается зрением.",
    source: "D&D 5e 2014 / SRD 5.1",
    related: ["Обнаружение", "Линия видимости"],
  },
};

let mechanicsGlossaryPromise = null;

function safeNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function safeText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return value.trim() || fallback;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object") {
    const direct = value.name || value.title || value.label || value.value || value.text || value.ru || value.en;
    if (direct !== undefined && direct !== value) return safeText(direct, fallback);
  }
  return fallback;
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function readBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (["1", "true", "yes", "да", "on", "enabled"].includes(raw)) return true;
    if (["0", "false", "no", "нет", "off", "disabled"].includes(raw)) return false;
  }
  return fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function roundTo(value, digits = 2) {
  const power = 10 ** digits;
  return Math.round((safeNumber(value, 0) + Number.EPSILON) * power) / power;
}

function normalizeIdentifier(value, fallback = "") {
  const raw = safeText(value, fallback).toLowerCase();
  return raw
    .replace(/ё/g, "е")
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-zа-я0-9-]/gi, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function normalizeDistanceMode(value) {
  const raw = normalizeIdentifier(value, "grid-5e");
  if (["euclidean", "3d-euclidean", "real", "realistic"].includes(raw)) return "euclidean";
  if (["manhattan", "taxicab"].includes(raw)) return "manhattan";
  if (["five-ten-five", "5105", "5-10-5", "alternating-diagonal"].includes(raw)) return "five_ten_five";
  if (["horizontal", "horizontal-only"].includes(raw)) return "horizontal_only";
  return "grid_5e";
}

function normalizeCoverKey(value, fallback = "none") {
  const raw = normalizeIdentifier(value, fallback);
  if (["half", "half-cover", "половинное", "половина", "12", "1-2"].includes(raw)) return "half";
  if (["three-quarters", "three-quarter", "three-quarters-cover", "34", "3-4", "три-четверти", "на-три-четверти"].includes(raw)) return "three_quarters";
  if (["full", "full-cover", "total", "полное", "полный"].includes(raw)) return "full";
  return "none";
}

function normalizeLightLevel(value, fallback = "bright") {
  const rawText = safeText(value, fallback).toLowerCase().replace(/ё/g, "е");
  const raw = normalizeIdentifier(rawText, fallback);
  if (/(magical[\s_-]*dark|магическ.*тьм|магическ.*темнот)/i.test(rawText)) return "magical_darkness";
  if (["magical-darkness", "magic-darkness", "магическая-тьма", "магическая-темнота"].includes(raw)) return "magical_darkness";
  if (/(darkness|dark|night|темнот|тьм|полная-темнота)/i.test(rawText)) return "darkness";
  if (/(dim|twilight|тускл|сумрак|полумрак|слаб.*свет)/i.test(rawText)) return "dim";
  if (/(bright|day|daylight|normal|обычн|ярк|дневн|светло)/i.test(rawText)) return "bright";
  return LIGHT_LEVELS[raw] ? raw : fallback;
}

function parseSenseRangeFromText(text, patterns = []) {
  const source = safeText(text, "");
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const amount = safeNumber(match[1], 0);
    const unit = safeText(match[2], "ft").toLowerCase();
    if (amount <= 0) continue;
    return /(?:м|metr|метр)/i.test(unit) ? roundTo(amount * FEET_PER_METER, 2) : amount;
  }
  return 0;
}

function normalizeVisionSenses(source = {}) {
  const rawSource = source && typeof source === "object" ? source : {};
  const sensesObject = rawSource.senses && typeof rawSource.senses === "object" && !Array.isArray(rawSource.senses)
    ? rawSource.senses
    : {};
  const sensesText = [
    safeText(rawSource.senses, ""),
    safeText(rawSource.statblock?.senses, ""),
    safeText(rawSource.bestiary_summary?.senses, ""),
    safeText(rawSource.combat_profile?.senses, ""),
    safeText(rawSource.darkvision, ""),
    safeText(rawSource.blindsight, ""),
    safeText(rawSource.truesight, ""),
    safeText(rawSource.tremorsense, ""),
    safeText(rawSource.devils_sight, ""),
    safeText(rawSource.features_text, ""),
  ].filter(Boolean).join("; ");

  const readRange = (keys, patterns) => {
    for (const key of keys) {
      const direct = rawSource[key] ?? sensesObject[key] ?? rawSource.combat_profile?.[key] ?? rawSource.scene_state?.[key];
      const numeric = safeNumber(direct, 0);
      if (numeric > 0) return numeric;
    }
    return parseSenseRangeFromText(sensesText, patterns);
  };

  return {
    normalVisionFt: Math.max(0, readRange(
      ["normal_vision_ft", "normalVisionFt", "vision_ft", "visionFt"],
      [/(?:обычное зрение|normal vision)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    ) || DEFAULT_NORMAL_VISION_FT),
    darkvisionFt: Math.max(0, readRange(
      ["darkvision_ft", "darkvisionFt", "darkvision"],
      [/(?:darkvision|темн(?:ое|ого) зрение|т[её]мное зрение)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    )),
    blindsightFt: Math.max(0, readRange(
      ["blindsight_ft", "blindsightFt", "blindsight"],
      [/(?:blindsight|слепое зрение)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    )),
    truesightFt: Math.max(0, readRange(
      ["truesight_ft", "truesightFt", "truesight"],
      [/(?:truesight|истинное зрение)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    )),
    tremorsenseFt: Math.max(0, readRange(
      ["tremorsense_ft", "tremorsenseFt", "tremorsense"],
      [/(?:tremorsense|чувство вибрации|чувство дрожи)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    )),
    devilsSightFt: Math.max(0, readRange(
      ["devils_sight_ft", "devilsSightFt", "devils_sight"],
      [/(?:devil'?s sight|дьявольское зрение)[^0-9]*(\d+(?:[.,]\d+)?)\s*(фт|feet|foot|фут|м|метр)/i],
    )),
    colorInDarkness: readBoolean(rawSource.color_in_darkness ?? sensesObject.color_in_darkness, false),
    rawText: sensesText,
  };
}

function normalizeSizeKey(value) {
  const raw = safeText(value, "medium").toLowerCase().replace(/ё/g, "е");
  if (/(gargantuan|исполин|колосс)/i.test(raw)) return "gargantuan";
  if (/(huge|огромн)/i.test(raw)) return "huge";
  if (/(large|больш)/i.test(raw)) return "large";
  if (/(small|маленьк|малый)/i.test(raw)) return "small";
  if (/(tiny|крошечн)/i.test(raw)) return "tiny";
  return "medium";
}

function normalizePoint(raw = {}, fallback = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    x: safeNumber(source.x ?? source.grid_x ?? source.left, safeNumber(fallback.x, 0)),
    y: safeNumber(source.y ?? source.grid_y ?? source.top, safeNumber(fallback.y, 0)),
    z: safeNumber(source.z ?? source.elevation ?? source.height, safeNumber(fallback.z, 0)),
  };
}

function normalizeWall(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const start = normalizePoint(source.start || source.a || {
    x: source.x1,
    y: source.y1,
    z: source.z1,
  });
  const end = normalizePoint(source.end || source.b || {
    x: source.x2,
    y: source.y2,
    z: source.z2,
  }, start);
  const bottomZ = safeNumber(source.bottom_z ?? source.z ?? Math.min(start.z, end.z), 0);
  const explicitTop = source.top_z ?? source.height_top;
  const heightFt = Math.max(0, safeNumber(source.height_ft ?? source.height, 20));
  const topZ = explicitTop !== undefined
    ? safeNumber(explicitTop, bottomZ + heightFt)
    : bottomZ + heightFt;

  return {
    id: safeText(source.id, `wall:${index + 1}`),
    start,
    end,
    bottomZ,
    topZ: Math.max(bottomZ, topZ),
    blocksSight: readBoolean(source.blocks_sight ?? source.blocks_vision ?? source.opaque, true),
    blocksProjectiles: readBoolean(source.blocks_projectiles ?? source.blocks_effect ?? source.blocks_movement, true),
    cover: normalizeCoverKey(source.cover || "full", "full"),
    label: safeText(source.label || source.name, "Стена"),
  };
}

function normalizeObstacle(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const shape = normalizeIdentifier(source.shape || source.type || (source.points ? "polygon" : "rect"), "rect");
  const x = safeNumber(source.x ?? source.left, 0);
  const y = safeNumber(source.y ?? source.top, 0);
  const width = Math.max(0, safeNumber(source.width ?? source.w, 0));
  const height = Math.max(0, safeNumber(source.height ?? source.h, 0));
  const points = safeArray(source.points || source.vertices).map((point) => normalizePoint(point));
  const bottomZ = safeNumber(source.bottom_z ?? source.z ?? source.elevation, 0);
  const objectHeightFt = Math.max(0, safeNumber(source.height_ft ?? source.object_height ?? source.cover_height, 5));
  const topZ = source.top_z !== undefined
    ? safeNumber(source.top_z, bottomZ + objectHeightFt)
    : bottomZ + objectHeightFt;

  return {
    id: safeText(source.id, `obstacle:${index + 1}`),
    shape: shape === "polygon" && points.length >= 3 ? "polygon" : "rect",
    x,
    y,
    width,
    height,
    points,
    bottomZ,
    topZ: Math.max(bottomZ, topZ),
    blocksSight: readBoolean(source.blocks_sight ?? source.blocks_vision ?? source.opaque, false),
    blocksProjectiles: readBoolean(source.blocks_projectiles ?? source.blocks_effect ?? source.blocks_movement, normalizeCoverKey(source.cover || "half", "half") !== "none"),
    cover: normalizeCoverKey(source.cover || "half", "half"),
    label: safeText(source.label || source.name, "Препятствие"),
  };
}

function normalizeLightSource(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const kind = normalizeIdentifier(source.kind || source.type || source.zone_type || source.light_type || "light", "light");
  const darkness = ["darkness", "magical-darkness", "magic-darkness", "тьма", "темнота"].includes(kind)
    || readBoolean(source.is_darkness ?? source.darkness, false);
  const magical = readBoolean(source.magical ?? source.is_magical, kind.includes("magical") || kind.includes("magic"));
  const shapeRaw = normalizeIdentifier(source.shape || (source.points ? "polygon" : (source.width || source.height ? "rect" : "circle")), "circle");
  const shape = shapeRaw === "polygon" ? "polygon" : shapeRaw === "rect" || shapeRaw === "rectangle" ? "rect" : "circle";
  const rect = {
    x: safeNumber(source.x ?? source.left, 0),
    y: safeNumber(source.y ?? source.top, 0),
    width: Math.max(0, safeNumber(source.width ?? source.w, 0)),
    height: Math.max(0, safeNumber(source.height ?? source.h, 0)),
  };
  const polygon = safeArray(source.points || source.vertices).map((point) => normalizePoint(point));
  const fallbackCenter = shape === "rect" && rect.width > 0 && rect.height > 0
    ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, z: safeNumber(source.z ?? source.elevation, 0) }
    : source;
  const position = normalizePoint(source.position || source.center || fallbackCenter);
  const brightRadiusFt = Math.max(0, safeNumber(
    source.bright_radius_ft
      ?? source.brightRadiusFt
      ?? source.bright_radius
      ?? (!darkness ? source.radius_ft : 0),
    0,
  ));

  // В редакторе сцены dim_radius_ft хранится как полный внешний радиус,
  // а не как добавка к яркому свету. Отдельное поле dim_additional_ft
  // поддерживается для источников, где действительно передана добавочная зона.
  const explicitDimTotal = safeNumber(
    source.dim_total_ft
      ?? source.dimTotalFt
      ?? source.dim_radius_ft
      ?? source.dimRadiusFt
      ?? source.dim_radius,
    0,
  );
  const dimAdditionalFt = Math.max(0, safeNumber(
    source.dim_additional_ft ?? source.dimAdditionalFt,
    0,
  ));
  const dimRadiusFt = explicitDimTotal > 0
    ? Math.max(brightRadiusFt, explicitDimTotal)
    : brightRadiusFt + dimAdditionalFt;

  const rectEquivalentRadius = shape === "rect"
    ? Math.hypot(rect.width / 2, rect.height / 2)
    : 0;
  const darknessRadiusFt = Math.max(0, safeNumber(
    source.darkness_radius_ft
      ?? source.darknessRadiusFt
      ?? (darkness ? (source.radius_ft ?? source.radius ?? rectEquivalentRadius) : 0),
    0,
  ));

  return {
    id: safeText(source.id, `light:${index + 1}`),
    label: safeText(source.label || source.name, darkness ? (magical ? "Магическая тьма" : "Область темноты") : "Источник света"),
    kind: darkness ? "darkness" : "light",
    magical,
    active: readBoolean(source.active ?? source.enabled, true),
    shape,
    rect,
    polygon,
    position: {
      ...position,
      z: safeNumber(source.z ?? source.elevation ?? source.height_ft, position.z),
    },
    brightRadiusFt,
    dimRadiusFt: Math.max(brightRadiusFt, dimRadiusFt),
    darknessRadiusFt,
    blocksByWalls: readBoolean(source.blocks_by_walls ?? source.occluded ?? source.respects_walls, true),
    penetratesMagicalDarkness: readBoolean(source.penetrates_magical_darkness, false),
    color: safeText(source.color, ""),
    sourceEntryId: safeText(source.source_entry_id || source.entry_id || source.owner_id, ""),
    raw: source,
  };
}

function normalizeCoverOverride(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    id: safeText(source.id, `cover-override:${index + 1}`),
    actorId: safeText(source.actor_id ?? source.source_id ?? source.from_entry_id, ""),
    targetId: safeText(source.target_id ?? source.to_entry_id, ""),
    cover: normalizeCoverKey(source.cover ?? source.value, "none"),
    reason: safeText(source.reason || source.note, "Укрытие задано мастером"),
    enabled: readBoolean(source.enabled, true),
  };
}

// Nested visibility and lighting checks receive the same scene in internal units.
const normalizedScenes = new WeakSet();

// Приводим сетку, стены, препятствия и освещение к совместимым входным данным геометрии.
export function normalizeSceneRulesScene(raw = {}) {
  if (normalizedScenes.has(raw)) return raw;
  const source = raw && typeof raw === "object" ? raw : {};
  const zones = safeArray(source.zones || source.areas || source.effects);

  const walls = [
    ...safeArray(source.walls),
    ...zones.filter((zone) => normalizeIdentifier(zone?.zone_type || zone?.type || zone?.kind) === "wall"),
  ].map(normalizeWall);

  const obstacles = [
    ...safeArray(source.obstacles || source.cover_objects || source.objects),
    ...zones.filter((zone) => ["obstacle", "cover", "blocker"].includes(normalizeIdentifier(zone?.zone_type || zone?.type || zone?.kind))),
  ].map(normalizeObstacle);

  const lightZones = zones.filter((zone) => [
    "light",
    "light-source",
    "bright-light",
    "dim-light",
    "darkness",
    "magical-darkness",
  ].includes(normalizeIdentifier(zone?.zone_type || zone?.type || zone?.kind)));
  const lightSources = [
    ...safeArray(source.light_sources || source.lightSources || source.lights),
    ...lightZones,
  ].map(normalizeLightSource);

  const ambientLight = normalizeLightLevel(
    source.ambient_light
      ?? source.ambientLight
      ?? source.light_level
      ?? source.lightLevel
      ?? source.light
      ?? source.lighting,
    "bright",
  );

  const scene = {
    id: safeText(source.id || source.scene_id, "scene"),
    mapName: safeText(source.map_name || source.name || source.title, "Сцена боя"),
    widthFt: Math.max(DEFAULT_GRID_SIZE_FT, safeNumber(source.width ?? source.map_width, 120)),
    heightFt: Math.max(DEFAULT_GRID_SIZE_FT, safeNumber(source.height ?? source.map_height, 80)),
    gridSizeFt: Math.max(1, safeNumber(source.grid_size_ft ?? source.grid_size ?? source.cell_size, DEFAULT_GRID_SIZE_FT)),
    distanceMode: normalizeDistanceMode(source.distance_mode || source.diagonal_mode || source.measurement_mode),
    elevationMode: safeText(source.elevation_mode, "volume"),
    coverMode: safeText(source.cover_mode, "hybrid"),
    ambientLight,
    ambientLightLabel: LIGHT_LEVELS[ambientLight]?.label || LIGHT_LEVELS.bright.label,
    lightSources,
    visionMaxFt: Math.max(DEFAULT_GRID_SIZE_FT, safeNumber(source.vision_max_ft ?? source.visionMaxFt, DEFAULT_NORMAL_VISION_FT)),
    fogOfWar: readBoolean(source.fog_of_war ?? source.fogOfWar, false),
    walls,
    obstacles,
    coverOverrides: safeArray(source.cover_overrides || source.coverOverrides).map(normalizeCoverOverride),
    zones,
  };
  normalizedScenes.add(scene);
  return scene;
}

export function normalizeSceneRulesEntry(raw = {}, index = 0, sceneRaw = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const scene = normalizeSceneRulesScene(sceneRaw);
  const position = normalizePoint(
    source.scene_state || source.position || source.map_position || source.scene || source,
    {
      x: scene.gridSizeFt * (index + 1),
      y: scene.gridSizeFt * (index + 1),
      z: 0,
    },
  );
  const size = SIZE_PROFILES[normalizeSizeKey(
    (source.size && typeof source.size === "object" ? (source.size.key || source.size.label) : source.size)
      || source.creature_size
      || source.snapshot?.size
      || source.bestiary_summary?.size
      || source.statblock?.size,
  )];
  const explicitFootprintFt = safeNumber(
    source.footprint_ft
      ?? source.footprintFt
      ?? source.scene_state?.footprint_ft
      ?? source.combat_profile?.footprint_ft,
    0,
  );
  const footprintFt = explicitFootprintFt > 0
    ? explicitFootprintFt
    : Math.max(scene.gridSizeFt, size.footprintCells * scene.gridSizeFt);
  const explicitHeightFt = safeNumber(
    source.height_ft
      ?? source.heightFt
      ?? source.scene_state?.height_ft
      ?? source.combat_profile?.height_ft,
    0,
  );

  return {
    id: safeText(source.entry_id || source.id, `entry:${index + 1}`),
    name: safeText(source.name || source.title, `Существо ${index + 1}`),
    disposition: normalizeIdentifier(
      source.disposition
        || source.attitude
        || source.relation
        || (String(source.entry_type || source.type || "").toLowerCase().includes("enemy") ? "hostile" : "friendly"),
      "neutral",
    ),
    lifeState: normalizeIdentifier(source.life_state || source.lifeState || source.status, "conscious"),
    position,
    size,
    footprintFt,
    heightFt: explicitHeightFt > 0 ? explicitHeightFt : size.heightFt,
    eyeHeightFt: Math.max(1, safeNumber(source.eye_height_ft ?? source.eyeHeightFt, (explicitHeightFt > 0 ? explicitHeightFt : size.heightFt) * 0.85)),
    coverOverride: normalizeCoverKey(
      source.cover_override
        || source.coverOverride
        || source.scene_state?.cover_override
        || source.scene_state?.cover
        || source.cover,
      "none",
    ),
    hidden: readBoolean(source.hidden ?? source.scene_state?.hidden, false),
    knownPosition: readBoolean(
      source.known_position
        ?? source.knownPosition
        ?? source.scene_state?.known_position
        ?? source.scene_state?.revealed
        ?? source.detected,
      !readBoolean(source.hidden ?? source.scene_state?.hidden, false),
    ),
    detectedBy: safeArray(source.detected_by || source.detectedBy || source.scene_state?.detected_by)
      .map((item) => safeText(item?.entry_id || item?.id || item, ""))
      .filter(Boolean),
    senses: normalizeVisionSenses(source),
    conditions: safeArray(source.conditions || source.condition_keys || source.condition_mechanics?.conditions)
      .map((condition) => normalizeIdentifier(condition?.key || condition?.id || condition?.name || condition))
      .filter(Boolean),
    raw: source,
  };
}

export function getCreatureFootprintRect(entryRaw = {}, sceneRaw = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const entry = normalizeSceneRulesEntry(entryRaw, 0, scene);
  const half = entry.footprintFt / 2;
  return {
    left: entry.position.x - half,
    right: entry.position.x + half,
    top: entry.position.y - half,
    bottom: entry.position.y + half,
    baseZ: entry.position.z,
    topZ: entry.position.z + entry.heightFt,
    center: {
      x: entry.position.x,
      y: entry.position.y,
      z: entry.position.z + entry.heightFt / 2,
    },
    eye: {
      x: entry.position.x,
      y: entry.position.y,
      z: entry.position.z + entry.eyeHeightFt,
    },
    footprintFt: entry.footprintFt,
    heightFt: entry.heightFt,
  };
}

function axisGap(minA, maxA, minB, maxB) {
  if (maxA < minB) return minB - maxA;
  if (maxB < minA) return minA - maxB;
  return 0;
}

function closestAxisPoints(minA, maxA, centerA, minB, maxB, centerB) {
  if (maxA < minB) return [maxA, minB];
  if (maxB < minA) return [minA, maxB];
  const overlapMin = Math.max(minA, minB);
  const overlapMax = Math.min(maxA, maxB);
  const shared = clamp((centerA + centerB) / 2, overlapMin, overlapMax);
  return [shared, shared];
}

function measureFiveTenFive(dx, dy, gridSizeFt) {
  const grid = Math.max(1, gridSizeFt);
  const stepsX = Math.max(0, Math.round(dx / grid));
  const stepsY = Math.max(0, Math.round(dy / grid));
  const diagonalSteps = Math.min(stepsX, stepsY);
  const straightSteps = Math.abs(stepsX - stepsY);
  const diagonalPairs = Math.floor(diagonalSteps / 2);
  const remainingDiagonal = diagonalSteps % 2;
  return (diagonalPairs * 15) + (remainingDiagonal * 5) + (straightSteps * 5);
}

function combineHorizontalDistance(dx, dy, mode, gridSizeFt) {
  if (mode === "euclidean") return Math.hypot(dx, dy);
  if (mode === "manhattan") return dx + dy;
  if (mode === "five_ten_five") return measureFiveTenFive(dx, dy, gridSizeFt);
  return Math.max(dx, dy);
}

function combineSpatialDistance(horizontal, vertical, mode) {
  if (mode === "horizontal_only") return horizontal;
  if (mode === "euclidean") return Math.hypot(horizontal, vertical);
  if (mode === "manhattan") return horizontal + vertical;
  return Math.max(horizontal, vertical);
}

// Расчёт дистанции по клеткам и высоте с выбранным правилом измерения.
export function measureCombatDistance(actorRaw = {}, targetRaw = {}, sceneRaw = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const actor = normalizeSceneRulesEntry(actorRaw, 0, scene);
  const target = normalizeSceneRulesEntry(targetRaw, 1, scene);
  const actorRect = getCreatureFootprintRect(actor, scene);
  const targetRect = getCreatureFootprintRect(target, scene);

  const dx = axisGap(actorRect.left, actorRect.right, targetRect.left, targetRect.right);
  const dy = axisGap(actorRect.top, actorRect.bottom, targetRect.top, targetRect.bottom);
  const dz = axisGap(actorRect.baseZ, actorRect.topZ, targetRect.baseZ, targetRect.topZ);
  const horizontal = combineHorizontalDistance(dx, dy, scene.distanceMode, scene.gridSizeFt);
  const geometricGap = combineSpatialDistance(horizontal, dz, scene.distanceMode);
  const sameEntity = actor.id === target.id;
  // Координаты токенов обозначают занятые клетки, а не физическое расстояние
  // между кожей существ. Поэтому соседние существа находятся в 5 футах, а
  // не в 0 футах. К геометрическому зазору добавляем одну клетку и для
  // клеточных режимов округляем вверх до целой клетки.
  const ruleDistanceRaw = sameEntity ? 0 : geometricGap + scene.gridSizeFt;
  const spatial = ["grid_5e", "five_ten_five", "manhattan"].includes(scene.distanceMode)
    ? (ruleDistanceRaw <= EPSILON ? 0 : Math.ceil((ruleDistanceRaw - EPSILON) / scene.gridSizeFt) * scene.gridSizeFt)
    : ruleDistanceRaw;

  const [actorX, targetX] = closestAxisPoints(
    actorRect.left,
    actorRect.right,
    actorRect.center.x,
    targetRect.left,
    targetRect.right,
    targetRect.center.x,
  );
  const [actorY, targetY] = closestAxisPoints(
    actorRect.top,
    actorRect.bottom,
    actorRect.center.y,
    targetRect.top,
    targetRect.bottom,
    targetRect.center.y,
  );
  const [actorZ, targetZ] = closestAxisPoints(
    actorRect.baseZ,
    actorRect.topZ,
    actorRect.center.z,
    targetRect.baseZ,
    targetRect.topZ,
    targetRect.center.z,
  );

  return {
    mode: scene.distanceMode,
    gridSizeFt: scene.gridSizeFt,
    horizontalFt: roundTo(horizontal),
    verticalFt: roundTo(dz),
    geometricGapFt: roundTo(geometricGap),
    distanceFt: roundTo(spatial),
    distanceCells: roundTo(spatial / scene.gridSizeFt),
    axisGapFt: {
      x: roundTo(dx),
      y: roundTo(dy),
      z: roundTo(dz),
    },
    closestPoints: {
      actor: { x: actorX, y: actorY, z: actorZ },
      target: { x: targetX, y: targetY, z: targetZ },
    },
    actor,
    target,
  };
}

function parseFirstNumber(value) {
  const match = String(value || "").replace(",", ".").match(/-?\d+(?:\.\d+)?/);
  return match ? safeNumber(match[0], 0) : 0;
}

function convertDistanceToFeet(value, unit = "ft") {
  const amount = Math.max(0, safeNumber(value, 0));
  const rawUnit = String(unit || "ft").toLowerCase();
  if (/(^m$|meter|metre|метр|м\.?$)/i.test(rawUnit)) return amount * FEET_PER_METER;
  if (/(cell|клет)/i.test(rawUnit)) return amount * DEFAULT_GRID_SIZE_FT;
  return amount;
}

function parseDistanceToken(text) {
  const match = String(text || "").match(/(\d+(?:[.,]\d+)?)\s*(фут(?:а|ов)?|фт\.?|feet|foot|ft\.?|метр(?:а|ов)?|м\.?|клет(?:ка|ки|ок)?)/i);
  if (!match) return null;
  const amount = safeNumber(match[1].replace(",", "."), 0);
  return {
    valueFt: roundTo(convertDistanceToFeet(amount, match[2]), 1),
    amount,
    unit: match[2],
  };
}

export function parseCombatRange(raw, options = {}) {
  const attackTypeHint = normalizeIdentifier(options.attackType || options.attack_type || "");
  const fallbackReachFt = Math.max(0, safeNumber(options.defaultReachFt ?? options.default_reach_ft, DEFAULT_GRID_SIZE_FT));
  const result = {
    sourceText: safeText(raw, ""),
    targetMode: "target",
    attackType: attackTypeHint || "unknown",
    reachFt: 0,
    normalFt: 0,
    longFt: 0,
    parsed: false,
    warnings: [],
  };

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    result.sourceText = safeText(raw.text || raw.label || raw.range_text, "");
    result.targetMode = normalizeIdentifier(raw.target_mode || raw.target || "target", "target");
    result.attackType = normalizeIdentifier(raw.attack_type || raw.type || result.attackType, result.attackType);
    result.reachFt = Math.max(0, safeNumber(raw.reach_ft ?? raw.reach ?? raw.melee_range_ft, 0));
    result.normalFt = Math.max(0, safeNumber(raw.normal_ft ?? raw.range_ft ?? raw.normal ?? raw.range, 0));
    result.longFt = Math.max(result.normalFt, safeNumber(raw.long_ft ?? raw.max_range_ft ?? raw.long ?? raw.maximum, result.normalFt));
    result.parsed = Boolean(result.reachFt || result.normalFt || ["self", "touch"].includes(result.targetMode));
    if (result.targetMode === "touch" && result.reachFt <= 0) result.reachFt = fallbackReachFt;
    return result;
  }

  const text = safeText(raw, "").replace(/ё/g, "е");
  const lower = text.toLowerCase();
  if (!text) {
    if (attackTypeHint === "melee") {
      result.reachFt = fallbackReachFt;
      result.parsed = true;
    } else {
      result.warnings.push("Дальность действия не указана в данных.");
    }
    return result;
  }

  if (/(на себя|самого себя|self)/i.test(lower)) {
    result.targetMode = "self";
    result.attackType = result.attackType === "unknown" ? "spell" : result.attackType;
    result.parsed = true;
    return result;
  }

  if (/(касание|touch)/i.test(lower)) {
    result.targetMode = "touch";
    result.reachFt = fallbackReachFt;
    result.attackType = result.attackType === "unknown" ? "melee" : result.attackType;
    result.parsed = true;
    return result;
  }

  const slashMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)(?:\s*(фут(?:а|ов)?|фт\.?|feet|foot|ft\.?|метр(?:а|ов)?|м\.?))?/i);
  if (slashMatch) {
    const unit = slashMatch[3] || "ft";
    result.normalFt = roundTo(convertDistanceToFeet(safeNumber(slashMatch[1].replace(",", "."), 0), unit), 1);
    result.longFt = roundTo(convertDistanceToFeet(safeNumber(slashMatch[2].replace(",", "."), 0), unit), 1);
    result.attackType = result.attackType === "unknown" ? "ranged" : result.attackType;
    result.parsed = true;
    return result;
  }

  const reachMatch = lower.match(/(?:досягаемость|reach)\s*(\d+(?:[.,]\d+)?)\s*(фут(?:а|ов)?|фт\.?|feet|foot|ft\.?|метр(?:а|ов)?|м\.?)/i);
  if (reachMatch) {
    result.reachFt = roundTo(convertDistanceToFeet(safeNumber(reachMatch[1].replace(",", "."), 0), reachMatch[2]), 1);
    result.attackType = "melee";
    result.parsed = true;
  }

  const token = parseDistanceToken(lower);
  if (token) {
    if (result.attackType === "melee" || /(ближн|melee|досягаемость|reach)/i.test(lower)) {
      result.reachFt = result.reachFt || token.valueFt;
      result.attackType = "melee";
    } else {
      result.normalFt = token.valueFt;
      result.longFt = token.valueFt;
      result.attackType = result.attackType === "unknown" ? "ranged" : result.attackType;
    }
    result.parsed = true;
  }

  // Некоторые парсеры сохраняют только число без единицы. Принимаем его как футы,
  // но обязательно возвращаем предупреждение, чтобы GM видел низкую уверенность.
  if (!result.parsed) {
    const numericOnly = parseFirstNumber(lower);
    if (numericOnly > 0) {
      if (result.attackType === "melee") result.reachFt = numericOnly;
      else {
        result.normalFt = numericOnly;
        result.longFt = numericOnly;
      }
      result.parsed = true;
      result.warnings.push("Единица дальности не указана; число принято за футы.");
    }
  }

  if (!result.parsed && attackTypeHint === "melee") {
    result.reachFt = fallbackReachFt;
    result.parsed = true;
    result.warnings.push("Досягаемость не найдена; использовано стандартное значение 5 футов.");
  }

  if (!result.parsed) result.warnings.push(`Не удалось разобрать дальность: «${text}».`);
  return result;
}

function orientation(a, b, c) {
  const value = ((b.y - a.y) * (c.x - b.x)) - ((b.x - a.x) * (c.y - b.y));
  if (Math.abs(value) <= EPSILON) return 0;
  return value > 0 ? 1 : 2;
}

function pointOnSegment(a, point, b) {
  return point.x <= Math.max(a.x, b.x) + EPSILON
    && point.x + EPSILON >= Math.min(a.x, b.x)
    && point.y <= Math.max(a.y, b.y) + EPSILON
    && point.y + EPSILON >= Math.min(a.y, b.y);
}

function segmentsIntersect(a1, a2, b1, b2) {
  const o1 = orientation(a1, a2, b1);
  const o2 = orientation(a1, a2, b2);
  const o3 = orientation(b1, b2, a1);
  const o4 = orientation(b1, b2, a2);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && pointOnSegment(a1, b1, a2)) return true;
  if (o2 === 0 && pointOnSegment(a1, b2, a2)) return true;
  if (o3 === 0 && pointOnSegment(b1, a1, b2)) return true;
  if (o4 === 0 && pointOnSegment(b1, a2, b2)) return true;
  return false;
}

function lineIntersectionParameter(rayStart, rayEnd, segmentStart, segmentEnd) {
  const dxRay = rayEnd.x - rayStart.x;
  const dyRay = rayEnd.y - rayStart.y;
  const dxSegment = segmentEnd.x - segmentStart.x;
  const dySegment = segmentEnd.y - segmentStart.y;
  const denominator = (dxRay * dySegment) - (dyRay * dxSegment);
  if (Math.abs(denominator) <= EPSILON) return null;

  const deltaX = segmentStart.x - rayStart.x;
  const deltaY = segmentStart.y - rayStart.y;
  const t = ((deltaX * dySegment) - (deltaY * dxSegment)) / denominator;
  const u = ((deltaX * dyRay) - (deltaY * dxRay)) / denominator;
  if (t < -EPSILON || t > 1 + EPSILON || u < -EPSILON || u > 1 + EPSILON) return null;
  return clamp(t, 0, 1);
}

function rayHeightAt(rayStart, rayEnd, t) {
  return rayStart.z + ((rayEnd.z - rayStart.z) * t);
}

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index, index += 1) {
    const currentPoint = polygon[index];
    const previousPoint = polygon[previous];
    const intersects = ((currentPoint.y > point.y) !== (previousPoint.y > point.y))
      && (point.x < ((previousPoint.x - currentPoint.x) * (point.y - currentPoint.y)) / ((previousPoint.y - currentPoint.y) || EPSILON) + currentPoint.x);
    if (intersects) inside = !inside;
  }
  return inside;
}

function obstaclePolygon(obstacle) {
  if (obstacle.shape === "polygon" && obstacle.points.length >= 3) return obstacle.points;
  return [
    { x: obstacle.x, y: obstacle.y },
    { x: obstacle.x + obstacle.width, y: obstacle.y },
    { x: obstacle.x + obstacle.width, y: obstacle.y + obstacle.height },
    { x: obstacle.x, y: obstacle.y + obstacle.height },
  ];
}

function getPolygonIntersectionParameter(rayStart, rayEnd, polygon) {
  const parameters = [];
  for (let index = 0; index < polygon.length; index += 1) {
    const a = polygon[index];
    const b = polygon[(index + 1) % polygon.length];
    const t = lineIntersectionParameter(rayStart, rayEnd, a, b);
    if (t !== null) parameters.push(t);
  }
  if (pointInPolygon(rayStart, polygon)) parameters.push(0);
  if (pointInPolygon(rayEnd, polygon)) parameters.push(1);
  if (!parameters.length) return null;
  return Math.min(...parameters);
}

function obstructionBlocksRay(obstruction, rayStart, rayEnd, purpose) {
  if (purpose === "sight" && !obstruction.blocksSight) return null;
  if (purpose === "projectile" && !obstruction.blocksProjectiles) return null;

  let t = null;
  if (obstruction.start && obstruction.end) {
    t = lineIntersectionParameter(rayStart, rayEnd, obstruction.start, obstruction.end);
  } else {
    t = getPolygonIntersectionParameter(rayStart, rayEnd, obstaclePolygon(obstruction));
  }
  if (t === null) return null;

  const heightAtIntersection = rayHeightAt(rayStart, rayEnd, t);
  if (heightAtIntersection < obstruction.bottomZ - EPSILON || heightAtIntersection > obstruction.topZ + EPSILON) return null;

  return {
    obstructionId: obstruction.id,
    label: obstruction.label,
    cover: obstruction.cover,
    t,
    intersection: {
      x: rayStart.x + ((rayEnd.x - rayStart.x) * t),
      y: rayStart.y + ((rayEnd.y - rayStart.y) * t),
      z: heightAtIntersection,
    },
  };
}

function buildTargetSamplePoints(entryRaw, sceneRaw) {
  const entry = normalizeSceneRulesEntry(entryRaw, 0, sceneRaw);
  const rect = getCreatureFootprintRect(entry, sceneRaw);
  const inset = Math.min(rect.footprintFt * 0.15, 1);
  const zLow = rect.baseZ + Math.min(entry.heightFt * 0.35, entry.heightFt);
  const zHigh = rect.baseZ + Math.min(entry.heightFt * 0.8, entry.heightFt);
  return [
    { key: "center", x: rect.center.x, y: rect.center.y, z: zHigh },
    { key: "top-left", x: rect.left + inset, y: rect.top + inset, z: zHigh },
    { key: "top-right", x: rect.right - inset, y: rect.top + inset, z: zHigh },
    { key: "bottom-left", x: rect.left + inset, y: rect.bottom - inset, z: zLow },
    { key: "bottom-right", x: rect.right - inset, y: rect.bottom - inset, z: zLow },
  ];
}

function findBlockingObstructions(scene, rayStart, rayEnd, purpose) {
  const candidates = [...scene.walls, ...scene.obstacles];
  return candidates
    .map((obstruction) => obstructionBlocksRay(obstruction, rayStart, rayEnd, purpose))
    .filter(Boolean)
    .sort((left, right) => left.t - right.t);
}

// Проверяем луч между позициями через препятствия; это основание для видимости и укрытия.
export function traceCombatLine(actorRaw = {}, targetRaw = {}, sceneRaw = {}, options = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const actor = normalizeSceneRulesEntry(actorRaw, 0, scene);
  const target = normalizeSceneRulesEntry(targetRaw, 1, scene);
  const purpose = options.purpose === "sight" ? "sight" : "projectile";
  const actorRect = getCreatureFootprintRect(actor, scene);
  const origin = {
    x: actorRect.eye.x,
    y: actorRect.eye.y,
    z: actorRect.eye.z,
  };
  const targetPoints = buildTargetSamplePoints(target, scene);
  const rays = targetPoints.map((point) => {
    const blockers = findBlockingObstructions(scene, origin, point, purpose);
    return {
      key: point.key,
      start: origin,
      end: point,
      blocked: blockers.length > 0,
      blockers,
    };
  });
  const blockedCount = rays.filter((ray) => ray.blocked).length;
  const openCount = rays.length - blockedCount;
  return {
    purpose,
    hasOpenRay: openCount > 0,
    fullyBlocked: openCount === 0,
    openCount,
    blockedCount,
    totalRays: rays.length,
    blockedRatio: rays.length ? blockedCount / rays.length : 0,
    rays,
  };
}

function distanceBetweenPoints3d(a = {}, b = {}) {
  const dx = safeNumber(b.x, 0) - safeNumber(a.x, 0);
  const dy = safeNumber(b.y, 0) - safeNumber(a.y, 0);
  const dz = safeNumber(b.z, 0) - safeNumber(a.z, 0);
  return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
}

function tracePointLine(sceneRaw = {}, startRaw = {}, endRaw = {}, purpose = "sight") {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const start = normalizePoint(startRaw);
  const end = normalizePoint(endRaw);
  const blockers = findBlockingObstructions(scene, start, end, purpose === "projectile" ? "projectile" : "sight");
  return {
    purpose,
    start,
    end,
    blocked: blockers.length > 0,
    blockers,
    firstBlocker: blockers[0] || null,
  };
}

function normalizeEntryLightSource(entryRaw = {}, index = 0, sceneRaw = {}) {
  const entry = normalizeSceneRulesEntry(entryRaw, index, sceneRaw);
  const source = entry.raw?.light_source
    || entry.raw?.lightSource
    || entry.raw?.emits_light
    || entry.raw?.scene_state?.light_source
    || null;
  if (!source) return null;
  const normalized = normalizeLightSource(
    source === true
      ? { bright_radius_ft: 20, dim_radius_ft: 20, label: `${entry.name}: свет` }
      : source,
    index,
  );
  return {
    ...normalized,
    id: safeText(normalized.id, `entry-light:${entry.id}`),
    sourceEntryId: entry.id,
    position: {
      x: entry.position.x,
      y: entry.position.y,
      z: entry.position.z + entry.eyeHeightFt,
    },
  };
}

function collectSceneLightSources(sceneRaw = {}, entriesRaw = []) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const dynamic = safeArray(entriesRaw)
    .map((entry, index) => normalizeEntryLightSource(entry, index, scene))
    .filter(Boolean);
  return [...scene.lightSources, ...dynamic].filter((source) => source.active);
}

function lightLevelRank(level) {
  return {
    magical_darkness: -2,
    darkness: -1,
    dim: 1,
    bright: 2,
  }[normalizeLightLevel(level, "bright")] ?? 0;
}

function strongestLightLevel(...levels) {
  return levels
    .map((level) => normalizeLightLevel(level, "bright"))
    .sort((left, right) => lightLevelRank(right) - lightLevelRank(left))[0] || "bright";
}

function pointInsideLightSource(point, source) {
  const distanceFt = distanceBetweenPoints3d(point, source.position);

  // Магическая тьма из редактора сцены создаётся прямоугольником двумя
  // кликами. Поэтому проверяем реальную форму зоны, а не только условный радиус.
  if (source.kind === "darkness" && source.shape === "rect" && source.rect?.width > 0 && source.rect?.height > 0) {
    const inside = point.x >= source.rect.x - EPSILON
      && point.x <= source.rect.x + source.rect.width + EPSILON
      && point.y >= source.rect.y - EPSILON
      && point.y <= source.rect.y + source.rect.height + EPSILON;
    return { distanceFt, band: inside ? "darkness" : "outside" };
  }

  if (source.kind === "darkness" && source.shape === "polygon" && safeArray(source.polygon).length >= 3) {
    return {
      distanceFt,
      band: pointInPolygon(point, source.polygon) ? "darkness" : "outside",
    };
  }

  if (source.kind === "darkness") {
    return {
      distanceFt,
      band: distanceFt <= source.darknessRadiusFt + EPSILON ? "darkness" : "outside",
    };
  }
  if (distanceFt <= source.brightRadiusFt + EPSILON) return { distanceFt, band: "bright" };
  if (distanceFt <= source.dimRadiusFt + EPSILON) return { distanceFt, band: "dim" };
  return { distanceFt, band: "outside" };
}

/**
 * Возвращает освещённость конкретной точки карты.
 * Источник света не проходит через непрозрачную стену, если для него включено
 * blocksByWalls. Область тьмы обрабатывается отдельно и имеет приоритет над
 * обычным светом; магическая тьма не снимается простым факелом.
 */
export function resolveCombatIlluminationAtPoint(pointRaw = {}, sceneRaw = {}, options = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const point = normalizePoint(pointRaw);
  const entries = safeArray(options.entries);
  const sources = collectSceneLightSources(scene, entries);
  const contributions = [];

  sources.forEach((source) => {
    const reach = pointInsideLightSource(point, source);
    if (reach.band === "outside") return;
    const line = source.blocksByWalls
      ? tracePointLine(scene, source.position, point, "sight")
      : { blocked: false, blockers: [] };
    if (line.blocked) {
      contributions.push({
        sourceId: source.id,
        label: source.label,
        kind: source.kind,
        band: reach.band,
        distanceFt: roundTo(reach.distanceFt, 2),
        blocked: true,
        blockers: line.blockers,
      });
      return;
    }
    contributions.push({
      sourceId: source.id,
      label: source.label,
      kind: source.kind,
      magical: source.magical,
      band: reach.band,
      distanceFt: roundTo(reach.distanceFt, 2),
      blocked: false,
      penetratesMagicalDarkness: source.penetratesMagicalDarkness,
    });
  });

  const active = contributions.filter((item) => !item.blocked);
  const magicalDarkness = active.find((item) => item.kind === "darkness" && item.magical);
  const ordinaryDarkness = active.find((item) => item.kind === "darkness" && !item.magical);
  const lightBands = active.filter((item) => item.kind === "light").map((item) => item.band);
  const penetratingLight = active.some((item) => item.kind === "light" && item.penetratesMagicalDarkness);

  let level = ordinaryDarkness ? "darkness" : scene.ambientLight;
  let source = ordinaryDarkness ? ordinaryDarkness.sourceId : "ambient";

  if (magicalDarkness && !penetratingLight) {
    level = "magical_darkness";
    source = magicalDarkness.sourceId;
  } else if (lightBands.length) {
    // Обычная темнота освещается факелом или заклинанием. Магическая тьма
    // остаётся отдельным более сильным состоянием и выше уже обработана.
    level = strongestLightLevel(level, ...lightBands);
    source = "light_source";
  }

  const rule = LIGHT_LEVELS[level] || LIGHT_LEVELS.bright;
  return {
    level,
    label: rule.label,
    lightlyObscured: rule.lightlyObscured,
    heavilyObscured: rule.heavilyObscured,
    source,
    point,
    ambientLight: scene.ambientLight,
    contributions,
  };
}

function entryIsInvisible(entry) {
  return entryHasCondition(entry, "invisible")
    || readBoolean(entry.raw?.invisible ?? entry.raw?.scene_state?.invisible, false);
}

function targetPositionKnown(observer, target) {
  if (target.id === observer.id) return true;
  if (target.detectedBy.includes(observer.id)) return true;
  if (readBoolean(target.raw?.revealed ?? target.raw?.scene_state?.revealed, false)) return true;
  return target.knownPosition && !target.hidden;
}

function sameGroundSurface(observer, target, scene) {
  const tolerance = Math.max(scene.gridSizeFt, 5);
  const observerFlying = readBoolean(observer.raw?.flying ?? observer.raw?.scene_state?.flying, false);
  const targetFlying = readBoolean(target.raw?.flying ?? target.raw?.scene_state?.flying, false);
  if (observerFlying || targetFlying) return false;
  return Math.abs(observer.position.z - target.position.z) <= tolerance + EPSILON;
}

/**
 * Персональная видимость: один и тот же токен может быть виден эльфу с
 * darkvision и не виден человеку. Геометрия, освещение и чувства считаются
 * раздельно, чтобы UI мог объяснить игроку точную причину результата.
 */
// Правила видимости цели: освещение, способности зрения, препятствия и состояния.
export function evaluateCombatVision(payload = {}) {
  const scene = normalizeSceneRulesScene(payload.scene || {});
  const observer = normalizeSceneRulesEntry(payload.observer || payload.actor || {}, 0, scene);
  const target = normalizeSceneRulesEntry(payload.target || {}, 1, scene);
  const entries = safeArray(payload.entries);
  const measurement = measureCombatDistance(observer, target, scene);
  const trace = traceCombatLine(observer, target, scene, { purpose: "sight" });
  const targetRect = getCreatureFootprintRect(target, scene);
  const illumination = resolveCombatIlluminationAtPoint(targetRect.eye, scene, { entries });
  const senses = observer.senses;
  const distanceFt = measurement.distanceFt;
  const invisible = entryIsInvisible(target);
  const knownPosition = targetPositionKnown(observer, target);
  const explanations = [];
  const warnings = [];

  let visible = false;
  let detected = false;
  let senseUsed = "normal_vision";
  let effectiveLightLevel = illumination.level;
  let colorVision = true;
  let perceptionDisadvantage = false;
  let attackDisadvantage = false;
  let reason = "";

  if (!trace.hasOpenRay) {
    reason = "Непрозрачное перекрытие полностью закрывает цель.";
    explanations.push(makeExplanation(
      "line-of-sight",
      "Обзор перекрыт",
      reason,
      { severity: "error", glossaryKey: "line-of-sight" },
    ));
    return {
      observerId: observer.id,
      targetId: target.id,
      visible: false,
      detected: false,
      knownPosition,
      senseUsed: "none",
      distanceFt,
      trace,
      illumination,
      effectiveLightLevel,
      colorVision: false,
      perceptionDisadvantage: false,
      attackDisadvantage: false,
      reason,
      explanations,
      warnings,
    };
  }

  if (senses.truesightFt > 0 && distanceFt <= senses.truesightFt + EPSILON) {
    visible = true;
    detected = true;
    senseUsed = "truesight";
    effectiveLightLevel = "bright";
    explanations.push(makeExplanation(
      "truesight",
      "Истинное зрение",
      `Цель находится в пределах ${senses.truesightFt} фт. истинного зрения. Освещение и невидимость не мешают обзору.`,
      { glossaryKey: "truesight" },
    ));
  } else if (senses.blindsightFt > 0 && distanceFt <= senses.blindsightFt + EPSILON) {
    visible = true;
    detected = true;
    senseUsed = "blindsight";
    effectiveLightLevel = "bright";
    colorVision = false;
    explanations.push(makeExplanation(
      "blindsight",
      "Слепое зрение",
      `Цель воспринимается без обычного зрения в пределах ${senses.blindsightFt} фт.`,
      { glossaryKey: "blindsight" },
    ));
  } else if (senses.devilsSightFt > 0 && distanceFt <= senses.devilsSightFt + EPSILON) {
    visible = !invisible;
    detected = visible || knownPosition;
    senseUsed = "devils_sight";
    effectiveLightLevel = "bright";
    explanations.push(makeExplanation(
      "darkvision",
      "Дьявольское зрение",
      `Обычная и магическая тьма не мешают зрению в пределах ${senses.devilsSightFt} фт.`,
      { glossaryKey: "darkvision" },
    ));
  } else {
    if (illumination.level === "bright") {
      visible = !invisible;
      effectiveLightLevel = "bright";
    } else if (illumination.level === "dim" && senses.darkvisionFt > 0 && distanceFt <= senses.darkvisionFt + EPSILON) {
      // Тёмное зрение повышает тусклый свет до яркого. Эта ветка должна идти
      // раньше общей обработки тусклого света, иначе бонус чувства теряется.
      visible = !invisible;
      senseUsed = "darkvision";
      effectiveLightLevel = "bright";
      explanations.push(makeExplanation(
        "darkvision",
        "Тёмное зрение",
        `Тусклый свет воспринимается как яркий в пределах ${senses.darkvisionFt} фт.`,
        { glossaryKey: "darkvision" },
      ));
    } else if (illumination.level === "dim") {
      visible = !invisible;
      effectiveLightLevel = "dim";
      perceptionDisadvantage = true;
      explanations.push(makeExplanation(
        "lighting",
        "Тусклый свет",
        "Цель видна, но область считается слабо заслонённой: проверки Восприятия, полагающиеся на зрение, совершаются с помехой.",
        { severity: "warning", glossaryKey: "lighting" },
      ));
    } else if (illumination.level === "darkness" && senses.darkvisionFt > 0 && distanceFt <= senses.darkvisionFt + EPSILON) {
      visible = !invisible;
      senseUsed = "darkvision";
      effectiveLightLevel = "dim";
      colorVision = senses.colorInDarkness;
      perceptionDisadvantage = true;
      explanations.push(makeExplanation(
        "darkvision",
        "Тёмное зрение",
        `Темнота воспринимается как тусклый свет в пределах ${senses.darkvisionFt} фт.`,
        { glossaryKey: "darkvision" },
      ));
    } else {
      visible = false;
      effectiveLightLevel = illumination.level;
      reason = illumination.level === "magical_darkness"
        ? "Цель скрыта магической тьмой. Обычное тёмное зрение не помогает."
        : "Цель находится в темноте за пределами доступного особого зрения.";
      explanations.push(makeExplanation(
        "heavily-obscured",
        illumination.label,
        reason,
        { severity: "error", glossaryKey: "heavily-obscured" },
      ));
    }

    if (invisible && !visible) {
      explanations.push(makeExplanation(
        "invisible",
        "Невидимая цель",
        "Обычное зрение не позволяет увидеть цель. Для прямого выбора требуется особое чувство или иная механика обнаружения.",
        { severity: "warning", glossaryKey: "invisible" },
      ));
    }

    detected = visible || knownPosition;
  }

  if (target.hidden && !knownPosition) {
    visible = false;
    detected = false;
    reason = "Цель скрывается и ещё не обнаружена этим наблюдателем.";
    explanations.push(makeExplanation(
      "hidden",
      "Скрытая цель",
      reason,
      { severity: "error", glossaryKey: "heavily-obscured" },
    ));
  }

  if (!visible && detected) {
    attackDisadvantage = true;
    warnings.push("Положение цели известно, но атакующий её не видит: атака получает помеху.");
  }

  if (!visible && senses.tremorsenseFt > 0 && distanceFt <= senses.tremorsenseFt + EPSILON && sameGroundSurface(observer, target, scene)) {
    detected = true;
    senseUsed = "tremorsense";
    attackDisadvantage = true;
    reason = "Цель обнаружена чувством вибрации, но не считается увиденной.";
    explanations.push(makeExplanation(
      "tremorsense",
      "Чувство вибрации",
      `${reason} Дальность чувства: ${senses.tremorsenseFt} фт.`,
      { severity: "warning", glossaryKey: "tremorsense" },
    ));
  }

  if (!reason) {
    reason = visible
      ? `Цель видна через ${senseUsed === "normal_vision" ? "обычное зрение" : senseUsed}.`
      : detected
        ? "Цель не видна, но её положение известно."
        : "Цель не видна и её положение не обнаружено.";
  }

  return {
    observerId: observer.id,
    targetId: target.id,
    visible,
    detected,
    knownPosition,
    senseUsed,
    distanceFt,
    trace,
    illumination,
    effectiveLightLevel,
    colorVision,
    perceptionDisadvantage,
    attackDisadvantage,
    reason,
    explanations,
    warnings,
  };
}

export function buildCombatVisionSnapshot(payload = {}) {
  const scene = normalizeSceneRulesScene(payload.scene || {});
  const observer = normalizeSceneRulesEntry(payload.observer || {}, 0, scene);
  const entries = safeArray(payload.entries);
  const targets = entries
    .map((entry, index) => normalizeSceneRulesEntry(entry, index, scene))
    .filter((entry) => entry.id !== observer.id)
    .map((target) => evaluateCombatVision({
      observer,
      target,
      scene,
      entries,
    }));

  return {
    rulesVersion: COMBAT_SCENE_RULES_VERSION,
    observerId: observer.id,
    sceneId: scene.id,
    visibleTargetIds: targets.filter((item) => item.visible).map((item) => item.targetId),
    detectedTargetIds: targets.filter((item) => item.detected).map((item) => item.targetId),
    hiddenTargetIds: targets.filter((item) => !item.detected).map((item) => item.targetId),
    targets,
  };
}

/**
 * Геометрическая маска обзора для SVG/canvas. Она учитывает стены и высокие
 * непрозрачные препятствия. Свет хранится в каждой точке отдельно: UI сможет
 * затемнить тёмные участки, но оставить освещённые островки за пределами
 * обычного радиуса токена.
 */
export function buildCombatVisionPolygon(observerRaw = {}, sceneRaw = {}, options = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const observer = normalizeSceneRulesEntry(observerRaw, 0, scene);
  const observerRect = getCreatureFootprintRect(observer, scene);
  const origin = observerRect.eye;
  const rayCount = clamp(Math.round(safeNumber(options.rayCount, 180)), 24, 720);
  const maxSenseFt = Math.max(
    observer.senses.normalVisionFt,
    observer.senses.darkvisionFt,
    observer.senses.blindsightFt,
    observer.senses.truesightFt,
    observer.senses.devilsSightFt,
    observer.senses.tremorsenseFt,
    scene.visionMaxFt,
  );
  const maxRangeFt = Math.max(scene.gridSizeFt, safeNumber(options.maxRangeFt, maxSenseFt));
  const entries = safeArray(options.entries);
  const points = [];

  for (let index = 0; index < rayCount; index += 1) {
    const angle = (index / rayCount) * Math.PI * 2;
    const end = {
      x: clamp(origin.x + (Math.cos(angle) * maxRangeFt), 0, scene.widthFt),
      y: clamp(origin.y + (Math.sin(angle) * maxRangeFt), 0, scene.heightFt),
      z: origin.z,
    };
    const blockers = findBlockingObstructions(scene, origin, end, "sight");
    const first = blockers[0] || null;
    const endpoint = first
      ? {
        x: origin.x + ((end.x - origin.x) * Math.max(0, first.t - 0.0001)),
        y: origin.y + ((end.y - origin.y) * Math.max(0, first.t - 0.0001)),
        z: origin.z,
      }
      : end;
    const illumination = resolveCombatIlluminationAtPoint(endpoint, scene, { entries });
    points.push({
      x: roundTo(endpoint.x, 3),
      y: roundTo(endpoint.y, 3),
      z: roundTo(endpoint.z, 3),
      angle: roundTo(angle, 5),
      blockedBy: first?.obstructionId || "",
      lightLevel: illumination.level,
    });
  }

  return {
    rulesVersion: COMBAT_SCENE_RULES_VERSION,
    observerId: observer.id,
    origin,
    maxRangeFt,
    rayCount,
    points,
    svgPoints: points.map((point) => `${point.x},${point.y}`).join(" "),
  };
}

function chooseHighestCover(...coverKeys) {
  const rank = {
    none: 0,
    half: 1,
    three_quarters: 2,
    full: 3,
  };
  return coverKeys
    .map((cover) => normalizeCoverKey(cover, "none"))
    .sort((left, right) => rank[right] - rank[left])[0] || "none";
}

function findManualCoverOverride(scene, actor, target) {
  const explicitRelation = scene.coverOverrides.find((override) => {
    if (!override.enabled) return false;
    const actorMatches = !override.actorId || override.actorId === actor.id;
    const targetMatches = !override.targetId || override.targetId === target.id;
    return actorMatches && targetMatches;
  });
  if (explicitRelation) {
    return {
      cover: explicitRelation.cover,
      source: "scene_override",
      reason: explicitRelation.reason,
    };
  }
  if (target.coverOverride !== "none") {
    return {
      cover: target.coverOverride,
      source: "target_legacy_override",
      reason: "Укрытие указано в настройках токена цели",
    };
  }
  return null;
}

export function resolveCombatCover(actorRaw = {}, targetRaw = {}, sceneRaw = {}, options = {}) {
  const scene = normalizeSceneRulesScene(sceneRaw);
  const actor = normalizeSceneRulesEntry(actorRaw, 0, scene);
  const target = normalizeSceneRulesEntry(targetRaw, 1, scene);
  const manual = findManualCoverOverride(scene, actor, target);
  const trace = traceCombatLine(actor, target, scene, { purpose: options.purpose || "projectile" });

  let automaticCover = "none";
  if (trace.fullyBlocked) automaticCover = "full";
  else if (trace.blockedRatio >= 0.7) automaticCover = "three_quarters";
  else if (trace.blockedRatio > 0) automaticCover = "half";

  const blockerCover = chooseHighestCover(
    ...trace.rays.flatMap((ray) => ray.blockers.map((blocker) => blocker.cover)),
  );
  // Метка «полное» у стены означает, что сама стена непробиваема, но не должна
  // превращать частично перекрытую цель в полностью закрытую. Полное укрытие
  // выдаём только когда перекрыты все проверочные лучи.
  if (!trace.fullyBlocked && blockerCover !== "full") {
    automaticCover = chooseHighestCover(automaticCover, blockerCover);
  }

  let cover = automaticCover;
  let source = "geometry";
  let reason = trace.blockedCount
    ? `Закрыто лучей к цели: ${trace.blockedCount} из ${trace.totalRays}`
    : "Между атакующим и целью нет препятствий";

  const mode = normalizeIdentifier(scene.coverMode, "hybrid");
  if (manual && ["manual", "hybrid", "gm", "override"].includes(mode)) {
    cover = manual.cover;
    source = manual.source;
    reason = manual.reason;
  } else if (manual && mode !== "geometry") {
    cover = manual.cover;
    source = manual.source;
    reason = manual.reason;
  }

  const rule = COVER_RULES[cover] || COVER_RULES.none;
  return {
    ...rule,
    source,
    reason,
    automaticCover,
    manualCover: manual?.cover || "none",
    trace,
  };
}

function normalizeAttackType(value, range) {
  const raw = normalizeIdentifier(value, "");
  if (["melee", "melee-weapon", "melee-spell", "ближняя", "ближний"].includes(raw)) return "melee";
  if (["ranged", "ranged-weapon", "ranged-spell", "дальняя", "дальний"].includes(raw)) return "ranged";
  if (range.reachFt > 0 && range.normalFt <= 0) return "melee";
  if (range.normalFt > 0) return "ranged";
  return "unknown";
}

function entryHasCondition(entry, conditionKey) {
  const normalized = normalizeIdentifier(conditionKey);
  return entry.conditions.some((condition) => condition === normalized);
}

function isCombatCapableThreat(entry) {
  return !["dead", "knocked-out", "knocked_out", "downed", "unconscious", "stable"].includes(entry.lifeState)
    && !entryHasCondition(entry, "incapacitated")
    && !entryHasCondition(entry, "stunned")
    && !entryHasCondition(entry, "paralyzed");
}

function dispositionsAreHostile(left, right) {
  if (left.id === right.id) return false;
  if (left.disposition === "hostile" && right.disposition !== "hostile") return true;
  if (right.disposition === "hostile" && left.disposition !== "hostile") return true;
  return false;
}

function resolveNearbyHostileThreat(actor, scene, entries) {
  return safeArray(entries)
    .map((entry, index) => normalizeSceneRulesEntry(entry, index, scene))
    .filter((entry) => dispositionsAreHostile(actor, entry))
    .filter(isCombatCapableThreat)
    .find((entry) => measureCombatDistance(actor, entry, scene).distanceFt <= 5 + EPSILON) || null;
}

function resolveAdvantageState(advantageReasons, disadvantageReasons) {
  const advantage = advantageReasons.length > 0;
  const disadvantage = disadvantageReasons.length > 0;
  if (advantage && disadvantage) return "normal";
  if (advantage) return "advantage";
  if (disadvantage) return "disadvantage";
  return "normal";
}

function makeExplanation(key, title, summary, extra = {}) {
  return {
    key,
    title,
    summary,
    severity: extra.severity || "info",
    value: extra.value,
    glossaryKey: extra.glossaryKey || key,
    source: extra.source || "rules",
  };
}

// Объединяем дистанцию, видимость и укрытие для подсказки действия; сервер может проверять разрешение отдельно.
export function evaluateCombatTargeting(payload = {}) {
  const scene = normalizeSceneRulesScene(payload.scene || {});
  const actor = normalizeSceneRulesEntry(payload.actor || {}, 0, scene);
  const target = normalizeSceneRulesEntry(payload.target || {}, 1, scene);
  const attack = payload.attack && typeof payload.attack === "object" ? payload.attack : {};
  const range = parseCombatRange(
    attack.range_spec
      || attack.range
      || attack.attack_range
      || attack.distance
      || attack.reach,
    {
      attackType: attack.attack_type || attack.type || attack.mode,
      defaultReachFt: attack.reach_ft || actor.raw?.reach_ft || 5,
    },
  );
  range.attackType = normalizeAttackType(attack.attack_type || attack.type || range.attackType, range);
  if (attack.reach_ft !== undefined) range.reachFt = Math.max(0, safeNumber(attack.reach_ft, range.reachFt || 5));
  if (attack.normal_range_ft !== undefined) range.normalFt = Math.max(0, safeNumber(attack.normal_range_ft, range.normalFt));
  if (attack.long_range_ft !== undefined) range.longFt = Math.max(range.normalFt, safeNumber(attack.long_range_ft, range.longFt));

  const measurement = measureCombatDistance(actor, target, scene);
  const vision = evaluateCombatVision({
    observer: actor,
    target,
    scene,
    entries: payload.entries || [],
  });
  const sightTrace = vision.trace;
  const projectileTrace = traceCombatLine(actor, target, scene, { purpose: "projectile" });
  const cover = resolveCombatCover(actor, target, scene, { purpose: "projectile" });
  const explanations = [];
  const blockers = [];
  const warnings = [...range.warnings, ...safeArray(vision.warnings)];
  const advantageReasons = [];
  const disadvantageReasons = [];

  let rangeBand = "unknown";
  let withinRange = true;
  let maxRangeFt = 0;

  if (range.targetMode === "self") {
    rangeBand = "self";
    withinRange = actor.id === target.id;
    if (!withinRange) blockers.push("Заклинание или способность применяется только на себя.");
  } else if (range.targetMode === "touch") {
    maxRangeFt = range.reachFt || 5;
    rangeBand = measurement.distanceFt <= maxRangeFt + EPSILON ? "touch" : "out_of_range";
    withinRange = rangeBand !== "out_of_range";
  } else if (range.attackType === "melee") {
    maxRangeFt = range.reachFt || 5;
    rangeBand = measurement.distanceFt <= maxRangeFt + EPSILON ? "melee" : "out_of_range";
    withinRange = rangeBand !== "out_of_range";
  } else if (range.normalFt > 0 || range.longFt > 0) {
    const normalFt = range.normalFt || range.longFt;
    const longFt = Math.max(normalFt, range.longFt || normalFt);
    maxRangeFt = longFt;
    if (measurement.distanceFt <= normalFt + EPSILON) rangeBand = "normal";
    else if (measurement.distanceFt <= longFt + EPSILON) rangeBand = "long";
    else rangeBand = "out_of_range";
    withinRange = rangeBand !== "out_of_range";
  } else {
    rangeBand = "unknown";
    warnings.push("У действия отсутствует структурированная дальность; GM должен подтвердить цель.");
  }

  explanations.push(makeExplanation(
    "distance",
    "Расстояние",
    `${measurement.distanceFt} фт. между ближайшими краями существ`,
    {
      value: measurement.distanceFt,
      glossaryKey: range.attackType === "melee" ? "reach" : "range",
    },
  ));

  if (!withinRange) {
    blockers.push(`Цель вне дальности: ${measurement.distanceFt} фт., максимум ${maxRangeFt || "не определён"} фт.`);
    explanations.push(makeExplanation(
      "out-of-range",
      "Вне дальности",
      `До цели ${measurement.distanceFt} фт., максимальная дальность действия — ${maxRangeFt || 0} фт.`,
      { severity: "error", glossaryKey: range.attackType === "melee" ? "reach" : "range" },
    ));
  } else if (rangeBand === "long") {
    disadvantageReasons.push("Цель находится на дальней дистанции оружия.");
    explanations.push(makeExplanation(
      "long-range",
      "Дальняя дистанция",
      `Цель дальше нормальной дальности ${range.normalFt} фт., поэтому дальняя атака получает помеху.`,
      { severity: "warning", glossaryKey: "long-range" },
    ));
  }

  const requiresSight = readBoolean(attack.requires_sight ?? attack.requiresSight, true);
  const requiresLineOfEffect = readBoolean(attack.requires_line_of_effect ?? attack.requiresLineOfEffect, true);
  const attackKindText = safeText(attack.attack_type || attack.type || attack.mode, "").toLowerCase();
  const spellLike = /spell|заклин|cantrip|заговор/i.test(attackKindText);
  const requiresVisibleTarget = readBoolean(
    attack.requires_visible_target ?? attack.requiresVisibleTarget,
    spellLike && requiresSight,
  );

  // Геометрическая линия и фактическая видимость — разные вещи. Обычная
  // оружейная атака по известной, но не видимой цели разрешается с помехой.
  // Заклинание с формулировкой «цель, которую вы видите» блокируется полностью.
  explanations.push(...safeArray(vision.explanations));
  if (!vision.visible) {
    if (!vision.detected) {
      blockers.push("Цель не видна и её положение не обнаружено.");
    } else if (requiresVisibleTarget) {
      blockers.push(vision.reason || "Для этого действия требуется видеть цель.");
    } else {
      disadvantageReasons.push("Положение цели известно, но атакующий её не видит.");
      explanations.push(makeExplanation(
        "invisible",
        "Атака по невидимой цели",
        "Положение цели известно, поэтому атаку можно совершить, но бросок получает помеху.",
        { severity: "warning", glossaryKey: "invisible" },
      ));
    }
  } else if (requiresSight) {
    explanations.push(makeExplanation(
      "line-of-sight",
      "Цель видна",
      `${vision.reason} Открыто лучей: ${sightTrace.openCount} из ${sightTrace.totalRays}.`,
      { glossaryKey: "line-of-sight" },
    ));
  }

  if (requiresLineOfEffect && projectileTrace.fullyBlocked) {
    blockers.push("Препятствие полностью блокирует линию эффекта.");
    explanations.push(makeExplanation(
      "line-of-effect",
      "Линия эффекта перекрыта",
      "Снаряд или эффект не может пройти через полностью закрывающую преграду.",
      { severity: "error", glossaryKey: "line-of-effect" },
    ));
  }

  if (cover.key !== "none") {
    const coverSummary = cover.blocksTargeting
      ? "Цель полностью закрыта и не может быть выбрана напрямую."
      : `Цель получает +${cover.acBonus} к КД и +${cover.dexSaveBonus} к спасброскам Ловкости против этого эффекта.`;
    explanations.push(makeExplanation(
      "cover",
      cover.label,
      coverSummary,
      {
        severity: cover.blocksTargeting ? "error" : "warning",
        value: cover.key,
        glossaryKey: "cover",
        source: cover.source,
      },
    ));
    if (cover.blocksTargeting) blockers.push("Цель имеет полное укрытие.");
  }

  if (entryHasCondition(target, "prone")) {
    if (measurement.distanceFt <= 5 + EPSILON) {
      advantageReasons.push("Атакующий находится в пределах 5 футов от лежащей цели.");
      explanations.push(makeExplanation(
        "prone-distance",
        "Лежащая цель рядом",
        "Атака по лежащей цели в пределах 5 футов получает преимущество.",
        { glossaryKey: "prone-distance" },
      ));
    } else {
      disadvantageReasons.push("Лежащая цель находится дальше 5 футов.");
      explanations.push(makeExplanation(
        "prone-distance",
        "Лежащая цель далеко",
        "Атака по лежащей цели с расстояния больше 5 футов получает помеху.",
        { severity: "warning", glossaryKey: "prone-distance" },
      ));
    }
  }

  if (range.attackType === "ranged") {
    const nearbyThreat = resolveNearbyHostileThreat(actor, scene, payload.entries || []);
    if (nearbyThreat) {
      disadvantageReasons.push(`Рядом находится враждебный противник: ${nearbyThreat.name}.`);
      explanations.push(makeExplanation(
        "ranged-threat",
        "Дальняя атака в ближнем бою",
        `${nearbyThreat.name} находится в пределах 5 футов, поэтому дальняя атака получает помеху.`,
        { severity: "warning", glossaryKey: "ranged-threat" },
      ));
    }
  }

  if (vision.attackDisadvantage && !disadvantageReasons.some((reason) => reason.includes("не видит"))) {
    disadvantageReasons.push("Атакующий не видит цель, хотя её положение известно.");
  }

  // Состояния из предыдущего прохода могут уже передать готовые причины.
  const actorMechanics = actor.raw?.condition_mechanics || actor.raw?.combat_profile?.condition_mechanics || {};
  const targetMechanics = target.raw?.condition_mechanics || target.raw?.combat_profile?.condition_mechanics || {};
  if (readBoolean(actorMechanics.attack_advantage, false)) advantageReasons.push("Состояние атакующего даёт преимущество.");
  if (readBoolean(actorMechanics.attack_disadvantage, false)) disadvantageReasons.push("Состояние атакующего даёт помеху.");
  if (readBoolean(targetMechanics.attacks_against_advantage, false)) advantageReasons.push("Состояние цели даёт преимущество атакам по ней.");
  if (readBoolean(targetMechanics.attacks_against_disadvantage, false)) disadvantageReasons.push("Состояние цели даёт помеху атакам по ней.");

  const advantageState = resolveAdvantageState(advantageReasons, disadvantageReasons);
  if (advantageReasons.length && disadvantageReasons.length) {
    explanations.push(makeExplanation(
      "advantage-disadvantage",
      "Преимущество и помеха отменились",
      "Есть причины и для преимущества, и для помехи, поэтому бросается один d20.",
      { glossaryKey: "advantage-disadvantage" },
    ));
  } else if (advantageState === "advantage") {
    explanations.push(makeExplanation(
      "advantage-disadvantage",
      "Преимущество",
      advantageReasons.join(" "),
      { glossaryKey: "advantage-disadvantage" },
    ));
  } else if (advantageState === "disadvantage") {
    explanations.push(makeExplanation(
      "advantage-disadvantage",
      "Помеха",
      disadvantageReasons.join(" "),
      { severity: "warning", glossaryKey: "advantage-disadvantage" },
    ));
  }

  const legal = blockers.length === 0;
  return {
    rulesVersion: COMBAT_SCENE_RULES_VERSION,
    legal,
    actorId: actor.id,
    targetId: target.id,
    actor,
    target,
    range,
    rangeBand,
    withinRange,
    maxRangeFt,
    measurement,
    vision,
    illumination: vision.illumination,
    lineOfSight: {
      required: requiresSight,
      available: vision.visible,
      geometricAvailable: sightTrace.hasOpenRay,
      detected: vision.detected,
      trace: sightTrace,
    },
    lineOfEffect: {
      required: requiresLineOfEffect,
      available: !projectileTrace.fullyBlocked,
      trace: projectileTrace,
    },
    cover,
    targetAcBonus: cover.acBonus,
    targetDexSaveBonus: cover.dexSaveBonus,
    advantageState,
    advantageReasons,
    disadvantageReasons,
    blockers,
    warnings,
    explanations,
    mechanicTerms: [...new Set(explanations.map((item) => item.glossaryKey).filter(Boolean))],
  };
}

export function buildCombatTargetingSummary(result = {}) {
  const distance = safeNumber(result.measurement?.distanceFt, 0);
  const parts = [`${distance} фт.`];

  const rangeLabel = {
    self: "на себя",
    touch: "касание",
    melee: "в досягаемости",
    normal: "нормальная дальность",
    long: "дальняя дистанция",
    out_of_range: "вне дальности",
    unknown: "дальность требует проверки",
  }[result.rangeBand] || "дальность не определена";
  parts.push(rangeLabel);

  if (result.lineOfSight?.required) parts.push(result.lineOfSight.available ? "цель видна" : "цель не видна");
  if (result.illumination?.label) parts.push(result.illumination.label.toLowerCase());
  if (result.vision?.senseUsed && result.vision.senseUsed !== "normal_vision") {
    const senseLabels = {
      darkvision: "тёмное зрение",
      blindsight: "слепое зрение",
      truesight: "истинное зрение",
      devils_sight: "дьявольское зрение",
      tremorsense: "чувство вибрации",
    };
    parts.push(senseLabels[result.vision.senseUsed] || result.vision.senseUsed);
  }
  if (result.cover?.key && result.cover.key !== "none") parts.push(result.cover.label.toLowerCase());
  if (result.advantageState === "advantage") parts.push("преимущество");
  if (result.advantageState === "disadvantage") parts.push("помеха");
  parts.push(result.legal ? "действие разрешено" : "действие запрещено");

  return parts.join(" • ");
}

export function buildCombatVisionSummary(result = {}) {
  const parts = [];
  const distanceFt = safeNumber(result.distanceFt, 0);
  if (distanceFt > 0) parts.push(`${distanceFt} фт.`);
  parts.push(result.visible ? "видит цель" : result.detected ? "цель обнаружена, но не видна" : "цель не обнаружена");
  if (result.illumination?.label) parts.push(result.illumination.label.toLowerCase());
  if (result.senseUsed && result.senseUsed !== "normal_vision" && result.senseUsed !== "none") {
    parts.push(result.senseUsed.replaceAll("_", " "));
  }
  if (result.perceptionDisadvantage) parts.push("помеха Восприятию");
  if (result.attackDisadvantage) parts.push("помеха атаке");
  return parts.join(" • ");
}

export function createMechanicsGlossaryIndex(dataset = {}) {
  const entries = Array.isArray(dataset) ? dataset : safeArray(dataset.entries);
  const index = {};

  entries.forEach((entry) => {
    if (!entry || typeof entry !== "object") return;
    const slug = normalizeIdentifier(entry.mechanic_data?.slug || entry.slug || entry.id || entry.title);
    if (!slug) return;
    const fullDescription = safeArray(entry.full_description).map((line) => safeText(line, "")).filter(Boolean);
    const shortRules = safeArray(entry.mechanics?.short_rules).map((line) => safeText(line, "")).filter(Boolean);
    const examples = safeArray(entry.mechanics?.examples).map((line) => safeText(line, "")).filter(Boolean);
    const tooltip = {
      key: slug,
      id: safeText(entry.id, slug),
      title: safeText(entry.title || entry.mechanic_data?.ru_name, slug),
      subtitle: safeText(entry.subtitle, ""),
      short: safeText(entry.summary || entry.body?.[0] || shortRules[0], ""),
      full: fullDescription,
      rules: shortRules,
      examples,
      related: safeArray(entry.related).map((item) => safeText(item, "")).filter(Boolean),
      source: safeText(entry.source, "D&D 5e 2014 / SRD 5.1"),
      sourceUrl: safeText(entry.source_url, ""),
      playerVisible: entry.player_visible !== false,
      gmOnly: readBoolean(entry.gm_only, false),
      reviewStatus: safeText(entry.review_status, ""),
      raw: entry,
    };
    index[slug] = tooltip;
    index[normalizeIdentifier(entry.title)] = tooltip;
    index[normalizeIdentifier(entry.mechanic_data?.ru_name)] = tooltip;
    index[normalizeIdentifier(entry.mechanic_data?.en_name)] = tooltip;
  });

  Object.entries(COMBAT_MECHANICS_FALLBACK).forEach(([key, value]) => {
    const normalizedKey = normalizeIdentifier(key);
    if (!index[normalizedKey]) index[normalizedKey] = { ...value, key: normalizedKey };
  });

  return index;
}

export async function loadCombatMechanicsGlossary(options = {}) {
  const url = safeText(options.url, DEFAULT_MECHANICS_DATASET_URL);
  const fetchImpl = options.fetchImpl || options.fetch || globalThis.fetch;
  const forceReload = readBoolean(options.forceReload, false);

  if (!forceReload && mechanicsGlossaryPromise) return mechanicsGlossaryPromise;

  mechanicsGlossaryPromise = (async () => {
    if (typeof fetchImpl !== "function") return createMechanicsGlossaryIndex({ entries: [] });
    try {
      const response = await fetchImpl(url, { cache: "no-cache" });
      if (!response?.ok) throw new Error(`HTTP ${response?.status || "error"}`);
      const dataset = await response.json();
      return createMechanicsGlossaryIndex(dataset);
    } catch (error) {
      console.warn("[combat-scene-rules] Не удалось загрузить справочник механик:", error);
      return createMechanicsGlossaryIndex({ entries: [] });
    }
  })();

  return mechanicsGlossaryPromise;
}

export function getCombatMechanicTooltip(term, glossaryIndex = {}) {
  const key = normalizeIdentifier(term);
  const direct = glossaryIndex[key];
  if (direct) return direct;
  const fallback = COMBAT_MECHANICS_FALLBACK[key];
  if (fallback) return { ...fallback, key };
  return {
    key,
    title: safeText(term, "Механика"),
    short: "Описание этой механики пока не найдено. GM может открыть исходное описание способности или правила.",
    full: [],
    rules: [],
    examples: [],
    related: [],
    source: "D&D Trader",
    sourceUrl: "",
    playerVisible: true,
    gmOnly: false,
    reviewStatus: "missing",
  };
}

export function buildCombatExplanationPayload(result = {}, glossaryIndex = {}) {
  return safeArray(result.explanations).map((explanation) => {
    const tooltip = getCombatMechanicTooltip(explanation.glossaryKey || explanation.key, glossaryIndex);
    return {
      ...explanation,
      tooltip,
    };
  });
}
