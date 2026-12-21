// ============================================================
// frontend/js/combat.js
// Battle UI renderer for Master Room.
// Owns only the combat surface; cabinet.js keeps API/data wiring.
// Round 29: reference battle screen + action composer + log journal.
// Round 33: action resolver MVP. Action type now changes the visible card,
// builds a readable reason, and can apply direct damage/healing via callbacks.
// Round 34: turn resources + defeated enemies. This is still not the final
// rules engine; it adds the combat-state contract for action/bonus/movement
// and makes dead enemies visually/turn-logically different from downed players.
// Round 35: attack-vs-AC MVP. The combat surface can now resolve weapon/monster
// attack rolls locally: d20 + attack bonus against target AC, roll damage on hit,
// call the parent HP callback, and write one readable journal line.
// Round 36: resource-first action picker. Actions are grouped by action economy,
// Round 37: focused resource picker. Only one resource panel is visible, GM tools are separate,
// Round 38: profile action catalog. Concrete attacks, spells and features from the
// resolved combat profile are shown directly; narrow-column layout no longer clips labels.
// Round 39: spell saves now roll against target modifiers, apply full/half/zero damage,
// Round 40: area metadata and multi-target spell resolution with one shared damage roll,
// Round 41: spell upcasting, detailed damage journal payloads and readable HP meters,
// Round 42: Extra Attack / Multiattack sequences. One action can contain several
// independent attacks, each with its own weapon, target, hit roll and damage roll;
// the action resource is spent once and the journal receives one detailed series event,
// respect resistance/immunity/vulnerability, and expose concentration checks to Master Room.
// movement bridges to the map panel, and the composer waits for an explicit action selection.
// spells/features are read from the LSS combat snapshot, GM tools are separated,
// spent resources are visible, and the local combat journal has useful filters.
// Combat Integrity Pass: выбранный круг каста, подготовленные заклинания,
// безопасные идентификаторы действий/результатов и сохранение полного профиля.
// Геометрия дальности, LoS, освещение и зоны карты идут следующими раундами.
// Round 52: несколько профилей магии, выбор standard/pact pool и контракт
// расходования классовых ресурсов для атомарной транзакции Master Room.
// Round 55: исполняемый контракт Бестиария. Действия, Multiattack, реакции,
// recharge, дневные заряды, легендарные и логовные действия читаются из
// bestiary_compiled, получают собственные ограничения и передаются в журнал.
// ============================================================

import {
  escapeHtml,
  formatTime,
  safeArray,
  safeNumber,
  safeText,
} from "./shared.js";

import {
  buildCombatTargetingSummary,
  evaluateCombatTargeting,
  getCombatMechanicTooltip,
  loadCombatMechanicsGlossary,
  measureCombatDistance,
} from "./modules/combat-scene-rules.js";

export const COMBAT_MODULE_VERSION = "combat-v22-reaction-queue-current-base";

export const COMBAT_REACTION_TRIGGERS = Object.freeze(["on_hit", "on_damage", "on_move", "on_cast", "on_save"]);

const COMBAT_BUILTIN_REACTIONS = Object.freeze([
  { id: "shield", name: "Shield", trigger: "on_hit", owner: "target", spell: true, spell_level: 1, effect: "shield", description: "+5 КД до начала следующего хода заклинателя, включая спровоцировавшую атаку." },
  { id: "counterspell", name: "Counterspell", trigger: "on_cast", owner: "opponent", spell: true, spell_level: 3, range_ft: 60, effect: "counterspell", description: "Прерывает сотворение заклинания. Для заклинаний выше потраченной ячейки требуется проверка характеристики заклинателя." },
  { id: "opportunity_attack", name: "Провоцированная атака", trigger: "on_move", owner: "threatener", effect: "opportunity_attack", description: "Одна рукопашная атака непосредственно перед выходом цели из досягаемости." },
  { id: "wrath_of_the_storm", name: "Wrath of the Storm", trigger: "on_hit", owner: "target", resource_key: "wrath_of_the_storm", effect: "retaliation_save", description: "Видимое существо в 5 футах совершает спасбросок Ловкости; 2d8 электричеством или звуком, половина при успехе." },
  { id: "guided_strike", name: "Guided Strike", trigger: "on_hit", owner: "actor", resource_key: "channel_divinity", spends_reaction: false, effect: "attack_bonus", value: 10, description: "Особое окно после броска, но до объявления результата: +10 к атаке за Channel Divinity. Реакцию не расходует." },
]);

function reactionId(prefix = "reaction") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function reactionText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return [value.name, value.title, value.label, value.description, value.text, value.summary].filter(Boolean).join(" ");
}

function reactionOwns(entry, reaction) {
  const haystack = [
    ...safeArray(entry?.reactions), ...safeArray(entry?.features), ...safeArray(entry?.spells),
    ...safeArray(entry?.class_resources), ...safeArray(entry?.bestiary_compiled?.reactions),
  ].map(reactionText).join(" | ").toLowerCase();
  const aliases = {
    shield: ["shield", "щит"], counterspell: ["counterspell", "контрзаклинание"],
    wrath_of_the_storm: ["wrath of the storm", "гнев бури"], guided_strike: ["guided strike", "направленный удар"],
  };
  if (reaction.id === "opportunity_attack") return safeArray(entry?.attacks).some((attack) => !/ranged|дальноб/i.test(reactionText(attack)));
  return safeArray(aliases[reaction.id] || [reaction.name]).some((name) => haystack.includes(String(name).toLowerCase()));
}

function normalizeBestiaryReaction(raw, index = 0) {
  const source = raw && typeof raw === "object" ? raw : { name: String(raw || "Реакция") };
  const text = reactionText(source).toLowerCase();
  let trigger = String(source.trigger || source.trigger_type || "").toLowerCase();
  if (!COMBAT_REACTION_TRIGGERS.includes(trigger)) {
    if (/cast|сотвор|заклинани/.test(text)) trigger = "on_cast";
    else if (/move|reach|движ|досягаем/.test(text)) trigger = "on_move";
    else if (/damage|урон/.test(text)) trigger = "on_damage";
    else if (/saving throw|спасброс/.test(text)) trigger = "on_save";
    else trigger = "on_hit";
  }
  const defaultOwner = trigger === "on_cast" ? "opponent" : trigger === "on_move" ? "threatener" : "target";
  return { ...source, id: String(source.id || source.slug || `monster-reaction-${index}`), name: safeText(source.name || source.title, `Реакция ${index + 1}`), trigger, owner: source.owner || defaultOwner, effect: source.effect || "bestiary_reaction", description: safeText(source.description || source.text || source.summary, "Реакция из compiled-бестиария") };
}

function reactionResource(entry, key) {
  if (!key) return { available: true, tracked: false };
  const row = safeArray(entry?.class_resources).find((item) => reactionText(item).toLowerCase().includes(String(key).replaceAll("_", " ")) || String(item?.id || item?.key || "") === key);
  if (!row) return { available: false, tracked: false, reason: `нет ресурса ${key}` };
  const current = safeNumber(row.current ?? row.remaining ?? row.value, 0);
  return { available: current > 0, tracked: true, current, reason: current > 0 ? "" : `ресурс ${row.label || row.name || key} исчерпан` };
}

function reactionUnavailable(entry, reaction, context = {}) {
  if (!entry) return "владелец реакции не найден";
  if (entry.hp_max > 0 && entry.hp_current <= 0) return "существо недееспособно";
  if (reaction.spends_reaction !== false && (entry.turn_flags?.reaction_used || entry.reaction_available === false || entry.reaction_ready === false)) return "реакция уже потрачена в этом раунде";
  if (context.visible_to_owner === false || context.can_see === false) return "триггер не виден существу";
  if (reaction.id === "shield" && context.attack_total != null && context.owner_ac != null && safeNumber(context.attack_total, 0) >= safeNumber(context.owner_ac, 0) + 5) return "Shield не изменит результат попадания";
  if (reaction.id === "counterspell" && context.distance_ft != null && safeNumber(context.distance_ft, 0) > 60) return "заклинатель дальше 60 футов";
  if (reaction.spell) {
    const slots = [
      ...safeArray(entry.spell_slots),
      ...safeArray(entry.spell_slot_pools).flatMap((pool) => safeArray(pool?.slots)),
      ...safeArray(entry.spellcasting?.pools).flatMap((pool) => safeArray(pool?.slots)),
    ];
    const needed = Math.max(1, safeNumber(reaction.spell_level, 1));
    const hasSlot = slots.some((slot, index) => safeNumber(slot?.level ?? slot?.circle, index + 1) >= needed && safeNumber(slot?.current ?? slot?.remaining ?? slot?.available ?? slot?.value, 0) > 0);
    if (!hasSlot) return `нет доступной ячейки ${needed} круга или выше`;
  }
  if (reaction.id === "opportunity_attack") {
    if (context.left_reach !== true) return "цель не покинула досягаемость";
    if (context.disengaged) return "цель использовала Disengage";
    if (context.forced_movement || context.teleport) return "принудительное перемещение или телепортация не провоцирует атаку";
    if (!reactionOwns(entry, reaction)) return "нет доступной рукопашной атаки";
  }
  const resource = reactionResource(entry, reaction.resource_key);
  if (!resource.available) return resource.reason;
  return "";
}

function reactionOwners(combat, trigger, context) {
  const byId = (id) => safeArray(combat.entries).find((entry) => String(entry.entry_id) === String(id || ""));
  const actor = byId(context.actor_entry_id);
  const target = byId(context.target_entry_id);
  if (trigger === "on_hit" || trigger === "on_damage" || trigger === "on_save") return { actor: [actor], target: [target], self: [target] };
  if (trigger === "on_cast") return { actor: [actor], target: [target], self: [target], opponent: safeArray(combat.entries).filter((entry) => entry.entry_id !== actor?.entry_id && (!context.opponent_entry_ids || safeArray(context.opponent_entry_ids).includes(entry.entry_id))) };
  return { actor: [actor], target: [target], self: [target], threatener: safeArray(context.threatener_entry_ids).map(byId).filter(Boolean) };
}

export function createCombatReactionTrigger(type, context = {}) {
  if (!COMBAT_REACTION_TRIGGERS.includes(type)) throw new Error(`Unknown combat reaction trigger: ${type}`);
  return { id: reactionId("trigger"), type, context: { ...context }, created_at: new Date().toISOString() };
}

export function queueCombatReactions(rawCombat, rawTrigger, pendingAction = null) {
  const combat = normalizeCombatState(rawCombat);
  const trigger = typeof rawTrigger === "string" ? createCombatReactionTrigger(rawTrigger) : rawTrigger;
  if (!trigger || !COMBAT_REACTION_TRIGGERS.includes(trigger.type)) throw new Error("Некорректный триггер реакции");
  const groups = reactionOwners(combat, trigger.type, trigger.context || {});
  const candidates = [], unavailable = [];
  safeArray(combat.entries).forEach((entry) => {
    const builtins = COMBAT_BUILTIN_REACTIONS.filter((reaction) => reaction.trigger === trigger.type && safeArray(groups[reaction.owner] || groups.self).some((owner) => owner?.entry_id === entry.entry_id) && reactionOwns(entry, reaction));
    const monsters = safeArray(entry.reactions || entry.bestiary_compiled?.reactions).map(normalizeBestiaryReaction).filter((reaction) => reaction.trigger === trigger.type && safeArray(groups[reaction.owner] || groups.self).some((owner) => owner?.entry_id === entry.entry_id));
    [...builtins, ...monsters].forEach((reaction) => {
      const reason = reactionUnavailable(entry, reaction, trigger.context || {});
      const candidate = { id: reactionId("candidate"), owner_entry_id: entry.entry_id, owner_name: entry.name, reaction, reason };
      (reason ? unavailable : candidates).push(candidate);
    });
  });
  const queue = { id: reactionId("queue"), status: candidates.length ? "waiting" : "resolved", trigger, pending_action: pendingAction, candidates, unavailable, decisions: [], cursor: 0, created_at: new Date().toISOString() };
  return { ...combat, reaction_queue: queue, action_paused: queue.status === "waiting", log: [...combat.log, ...unavailable.map((item) => normalizeCombatLogEntry({ event_type: "reaction", actor_name: item.owner_name, action_name: item.reaction.name, outcome: `Недоступна: ${item.reason}`, reason: `${trigger.type}: ${item.reason}` }, combat.log.length))] };
}

export function resolveCombatReaction(rawCombat, choice = {}) {
  const combat = normalizeCombatState(rawCombat);
  const queue = combat.reaction_queue;
  if (!queue || queue.status !== "waiting") return { combat, resolved: false, reason: "нет ожидающей реакции" };
  const candidate = safeArray(queue.candidates)[Math.max(0, safeNumber(queue.cursor, 0))];
  if (!candidate) return { combat: { ...combat, reaction_queue: { ...queue, status: "resolved" }, action_paused: false }, resolved: true };
  const use = choice.use === true || choice.decision === "use";
  const owner = combat.entries.find((entry) => entry.entry_id === candidate.owner_entry_id);
  const entries = combat.entries.map((entry) => entry.entry_id !== owner?.entry_id || !use || candidate.reaction.spends_reaction === false ? entry : { ...entry, reaction_available: false, reaction_ready: false, turn_flags: { ...entry.turn_flags, reaction_used: true } });
  const decision = { candidate_id: candidate.id, owner_entry_id: candidate.owner_entry_id, owner_name: candidate.owner_name, reaction_id: candidate.reaction.id, reaction_name: candidate.reaction.name, decision: use ? "used" : "skipped", reason: use ? (choice.reason || "реакция применена") : (choice.reason || "реакция пропущена"), effect: use ? { type: candidate.reaction.effect, value: candidate.reaction.value, spell_level: safeNumber(choice.spell_level, candidate.reaction.spell_level || 0), attack_id: choice.attack_id || "" } : null, created_at: new Date().toISOString() };
  const nextCursor = safeNumber(queue.cursor, 0) + 1;
  const done = nextCursor >= safeArray(queue.candidates).length;
  const nextQueue = { ...queue, cursor: nextCursor, decisions: [...safeArray(queue.decisions), decision], status: done ? "resolved" : "waiting", resolved_at: done ? new Date().toISOString() : null };
  const logEntry = normalizeCombatLogEntry({ event_type: "reaction", actor_name: candidate.owner_name, action_name: candidate.reaction.name, outcome: use ? "Применена" : "Пропущена", reason: `${queue.trigger.type}: ${decision.reason}` }, combat.log.length);
  return { combat: { ...combat, entries, reaction_queue: nextQueue, action_paused: !done, reaction_effects: [...safeArray(combat.reaction_effects), ...(decision.effect ? [{ ...decision.effect, owner_entry_id: candidate.owner_entry_id, trigger_id: queue.trigger.id }] : [])], log: [...combat.log, logEntry] }, resolved: true, decision, resume_action: done ? queue.pending_action : null };
}

let COMBAT_MECHANICS_GLOSSARY = {};
let COMBAT_MECHANICS_GLOSSARY_READY = false;

// UI иногда использует короткие внутренние названия, а справочник хранит
// канонические slug. Все переходы собраны здесь, чтобы кнопка «?» никогда
// не открывала пустую карточку из-за несовпавшего имени.
const COMBAT_MECHANIC_ALIASES = {
  movement: "movement-speed",
  "action-economy": "action",
  "object-interaction": "object-interaction",
  "armor-class": "armor-class",
  "lighting-visibility": "light-vision",
  lighting: "light-vision",
  scene: "combat-scene",
};

// Локальная памятка — обязательная страховка. Даже если JSON не загрузился,
// игрок всё равно получает нормальное объяснение, а не пустое окно.
const COMBAT_MECHANICS_LOCAL = {
  "combat-scene": {
    key: "combat-scene",
    title: "Боевая сцена",
    short: "Сцена — это игровое поле текущей встречи: карта, сетка, положение и размер токенов, свет, стены, укрытия, высота, поверхности и опасные зоны.",
    rules: [
      "Координаты и размер токенов нужны для расстояния, досягаемости и областей действия.",
      "Стены и препятствия определяют линию видимости, линию эффекта и укрытие.",
      "Освещение и чувства существа определяют, видит ли оно конкретную цель.",
      "Поверхности, ловушки и зоны меняют стоимость движения и могут срабатывать при входе, выходе, начале или конце хода.",
      "Если часть сцены не настроена, Combat UI показывает предупреждение, а решение остаётся за GM.",
    ],
    examples: [
      "Клетка 5 футов: соседние клетки обычно находятся в пределах обычной досягаемости.",
      "Стена между лучником и целью блокирует прямую атаку, даже если дальности оружия хватает.",
      "Цель в темноте может быть видна эльфу с тёмным зрением и не видна человеку.",
    ],
    source: "D&D Trader: контракт сцены на основе D&D 5e 2014",
  },
  "armor-class": {
    key: "armor-class",
    title: "Класс Доспеха (КД)",
    short: "КД — число, которое должна достичь или превысить атака, чтобы попасть по цели.",
    rules: [
      "Бросок атаки: d20 + бонус атаки против итогового КД цели.",
      "Щит, броня, Ловкость, укрытие, предметы и эффекты могут менять итоговый КД.",
      "Половинное укрытие обычно даёт +2 КД, укрытие на три четверти — +5 КД.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  "object-interaction": {
    key: "object-interaction",
    title: "Взаимодействие с предметом",
    short: "Один простой контакт с окружением обычно можно совместить с движением или действием: достать оружие, открыть дверь, поднять небольшой предмет.",
    rules: [
      "Второе существенное взаимодействие в тот же ход может потребовать отдельного действия.",
      "Сложное использование предмета или магического устройства подчиняется описанию конкретного предмета.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  "movement-speed": {
    key: "movement-speed",
    title: "Передвижение и скорость",
    short: "За свой ход существо может переместиться на расстояние не больше доступной скорости, разделяя движение до и после действий.",
    rules: [
      "Сложная местность обычно требует 2 фута движения за каждый пройденный фут.",
      "Подъём из положения лёжа обычно тратит половину скорости.",
      "Рывок добавляет к доступному движению величину текущей скорости.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  action: {
    key: "action",
    title: "Основное действие",
    short: "Обычно в свой ход существо получает одно действие: Атака, Заклинание, Рывок, Отход, Уклонение, Помощь, Скрыться, Подготовка или другое разрешённое действие.",
    rules: [
      "Extra Attack меняет число атак внутри действия Атака, но не выдаёт второе отдельное действие.",
      "Дополнительное действие возможно только от конкретной особенности или эффекта, например Action Surge или Haste.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  "bonus-action": {
    key: "bonus-action",
    title: "Бонусное действие",
    short: "Бонусное действие появляется только тогда, когда конкретная способность, заклинание или предмет прямо разрешает его использовать.",
    rules: [
      "Само по себе каждое существо не получает универсальный список бонусных действий.",
      "За ход можно использовать не более одного бонусного действия.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  reaction: {
    key: "reaction",
    title: "Реакция",
    short: "Реакция — быстрый ответ на конкретный триггер, который может произойти в свой или чужой ход.",
    rules: [
      "После использования реакция обычно восстанавливается в начале следующего хода существа.",
      "Атака по возможности — один из вариантов реакции, но не единственный.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
  "light-vision": {
    key: "light-vision",
    title: "Освещение и видимость",
    short: "Свет, темнота, препятствия и чувства наблюдателя определяют, видит ли он конкретную цель.",
    rules: [
      "Яркий свет позволяет видеть обычно.",
      "Тусклый свет создаёт лёгкое заслонение и мешает проверкам Восприятия, основанным на зрении.",
      "Темнота создаёт сильное заслонение; тёмное зрение воспринимает обычную темноту как тусклый свет в пределах своей дальности.",
      "Тёмное зрение не позволяет видеть сквозь непрозрачную стену и обычно не побеждает магическую тьму.",
    ],
    source: "D&D 5e 2014 / SRD 5.1",
  },
};

const DICE_PRESETS = ["d4", "d6", "d8", "d10", "d12", "d20", "d100"];

const LOG_FILTERS = [
  { key: "all", label: "Все" },
  { key: "combat", label: "Бой" },
  { key: "move", label: "Движение" },
  { key: "attack", label: "Атаки" },
  { key: "spell", label: "Заклинания" },
  { key: "hp", label: "HP" },
  { key: "effect", label: "Эффекты" },
  { key: "dice", label: "Кубы/проверки" },
  { key: "system", label: "Система" },
  { key: "note", label: "Заметки" },
];

const ACTION_PRESETS = [
  // resource: which per-turn slot this action normally spends.
  // The parent Master Room callback can persist it later; for now we send it
  // in roll payloads and render the current availability.
  { key: "attack", label: "Атака", icon: "⚔", eventType: "attack", dice: "d20", reason: "Атака", resource: "action" },
  { key: "spell", label: "Заклинание", icon: "✦", eventType: "spell", dice: "d20", reason: "Заклинание", resource: "action" },
  { key: "damage", label: "Урон", icon: "🔥", eventType: "damage", dice: "1d8", reason: "Урон", resource: "none" },
  { key: "heal", label: "Лечение", icon: "✚", eventType: "heal", dice: "1d8", reason: "Лечение", resource: "none" },
  { key: "movement", label: "Движение", icon: "➜", eventType: "move", dice: "", reason: "Движение", resource: "movement" },
  // Обычный спасбросок не расходует реакцию. Реакция — отдельный ресурс для
  // реакционных действий, а не для броска, вызванного чужим эффектом.
  { key: "save", label: "Спасбросок", icon: "🛡", eventType: "save", dice: "d20", reason: "Спасбросок", resource: "none" },
  { key: "check", label: "Проверка", icon: "◇", eventType: "check", dice: "d20", reason: "Проверка", resource: "action" },
  { key: "effect", label: "Эффект", icon: "☄", eventType: "effect", dice: "d20", reason: "Эффект / состояние", resource: "free_action" },
  { key: "note", label: "Заметка", icon: "✎", eventType: "note", dice: "d20", reason: "Заметка боя", resource: "none" },
];

const TURN_RESOURCE_OPTIONS = [
  { key: "action", label: "Основное действие", short: "Действие" },
  { key: "bonus_action", label: "Бонусное действие", short: "Бонус" },
  { key: "movement", label: "Движение", short: "Движение" },
  { key: "reaction", label: "Реакция", short: "Реакция" },
  { key: "free_action", label: "Свободное действие", short: "Своб." },
  { key: "object_interaction", label: "Взаимодействие с предметом", short: "Предмет" },
  { key: "none", label: "GM / без траты ресурса", short: "GM" },
];

const ABILITY_OPTIONS = [
  ["str", "Сила"],
  ["dex", "Ловкость"],
  ["con", "Телосложение"],
  ["int", "Интеллект"],
  ["wis", "Мудрость"],
  ["cha", "Харизма"],
];

const ACTION_MODE_COPY = {
  attack: { title: "Атака", hint: "d20 + бонус атаки против КД цели. При попадании урон бросается и применяется к выбранной цели после подтверждения." },
  spell: { title: "Заклинание", hint: "Выбери заклинание из LSS: ресурс, круг, дальность, атака или спасбросок и эффект подставятся из профиля персонажа." },
  damage: { title: "Урон", hint: "Прямое уменьшение HP выбранной цели. Если указано число урона — применится к цели и попадёт в журнал." },
  heal: { title: "Лечение", hint: "Прямое восстановление HP выбранной цели. Если указано число лечения — применится к цели и попадёт в журнал." },
  movement: { title: "Движение", hint: "Тратит доступные футы. Точное перемещение и проверку клеток выполняй на карте сцены; здесь фиксируется тип манёвра." },
  save: { title: "Спасбросок", hint: "d20 + модификатор выбранной характеристики против Сл. Авто-успех/провал сделаем после DC-engine." },
  check: { title: "Проверка", hint: "d20 + модификатор характеристики/навыка. Можно использовать для Атлетики, Скрытности, Анализа и т.д." },
  effect: { title: "Эффект", hint: "Записывает состояние, баф, дебаф или сценический эффект. Авто-длительности позже." },
  note: { title: "Заметка", hint: "Быстрая запись в журнал боя без расхода ресурса хода и без обязательного броска." },
  roll: { title: "Бросок", hint: "Свободный бросок куба без правил. Для быстрых GM-проверок." },
};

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

function normalizeScope(value) {
  const raw = String(value || "public").trim().toLowerCase();
  return ["public", "gm_only", "owner_only", "revealed"].includes(raw) ? raw : "public";
}

function normalizeEntryType(value, fallback = "member") {
  const raw = String(value || fallback).trim().toLowerCase();
  if (["enemy", "npc", "member"].includes(raw)) return raw;
  return fallback;
}

function normalizeEventType(value) {
  const raw = String(value || "note").trim().toLowerCase();
  if (["attack", "spell", "damage", "heal", "save", "check", "effect", "move", "roll", "turn", "round", "sync", "spawn", "note"].includes(raw)) {
    return raw;
  }
  return "note";
}

function resolveEntryId(entry, index = 0) {
  const direct = String(entry?.entry_id || "").trim();
  if (direct) return direct;
  if (entry?.membership_id) return `member:${entry.membership_id}`;
  if (entry?.id) return String(entry.id);
  return `entry:${index + 1}`;
}

function normalizeAbilities(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    str: safeNumber(source.str ?? source.strength ?? source.сила, 10),
    dex: safeNumber(source.dex ?? source.dexterity ?? source.ловкость, 10),
    con: safeNumber(source.con ?? source.constitution ?? source.телосложение, 10),
    int: safeNumber(source.int ?? source.intelligence ?? source.интеллект, 10),
    wis: safeNumber(source.wis ?? source.wisdom ?? source.мудрость, 10),
    cha: safeNumber(source.cha ?? source.charisma ?? source.харизма, 10),
  };
}

function getAbilityMod(score) {
  const mod = Math.floor((safeNumber(score, 10) - 10) / 2);
  return mod >= 0 ? `+${mod}` : String(mod);
}

function readBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (["1", "true", "yes", "да", "available", "ready"].includes(raw)) return true;
    if (["0", "false", "no", "нет", "spent", "used", "done"].includes(raw)) return false;
  }
  return fallback;
}

function normalizeTurnResources(source, speed = 30) {
  const data = source && typeof source === "object" ? source : {};
  const turn = data.turn_resources || data.turnResources || data.resources || data;
  const movementTotal = Math.max(0, safeNumber(turn.movement_total ?? turn.movement ?? turn.speed ?? speed, speed));
  const movementUsed = Math.max(0, safeNumber(turn.movement_used ?? turn.used_movement, 0));
  const explicitRemaining = turn.movement_remaining ?? turn.remaining_movement;
  const movementRemaining = Math.max(0, explicitRemaining === undefined ? movementTotal - movementUsed : safeNumber(explicitRemaining, movementTotal));

  return {
    action_available: readBool(turn.action_available ?? turn.action, true),
    bonus_action_available: readBool(turn.bonus_action_available ?? turn.bonus_action ?? turn.bonus, true),
    reaction_available: readBool(turn.reaction_available ?? turn.reaction, true),
    free_action_available: readBool(turn.free_action_available ?? turn.free_action, true),
    object_interaction_available: readBool(turn.object_interaction_available ?? turn.object_interaction, true),
    movement_total: movementTotal,
    movement_used: movementUsed,
    movement_remaining: movementRemaining,
  };
}

function deriveCombatStatus({ entryType, entityKind, hpCurrent, hpMax, rawStatus }) {
  const raw = String(rawStatus || "ready").trim().toLowerCase();
  if (["dead", "killed", "defeated", "down", "unconscious", "dying"].includes(raw)) return raw;
  const kind = String(entityKind || entryType || "").trim().toLowerCase();
  const hasHp = Number.isFinite(Number(hpMax)) && Number(hpMax) > 0;
  if (hasHp && Number(hpCurrent) <= 0) {
    if (kind === "enemy" || entryType === "enemy") return "dead";
    return "down";
  }
  return raw || "ready";
}

function isDeadEnemy(entry) {
  const status = String(entry?.status || "").trim().toLowerCase();
  const kind = String(entry?.entity_kind || entry?.entry_type || "").trim().toLowerCase();
  return (kind === "enemy" || entry?.entry_type === "enemy") && (status === "dead" || status === "killed" || status === "defeated" || safeNumber(entry?.hp_current, 1) <= 0);
}

function isTurnEligible(entry) {
  if (!entry) return false;
  // Dead enemies are skipped automatically. Downed players are intentionally
  // not skipped here: later they can use death saves / receive help.
  return !isDeadEnemy(entry);
}

function getTurnResourceMeta(key) {
  const raw = String(key || "none").trim();
  return TURN_RESOURCE_OPTIONS.find((item) => item.key === raw) || TURN_RESOURCE_OPTIONS.at(-1);
}

function getActionResource(actionKey) {
  return getActionPreset(actionKey).resource || "none";
}

export function normalizeCombatEntry(entry, index = 0) {
  const source = entry && typeof entry === "object" ? entry : {};
  const entryId = resolveEntryId(source, index);
  const entryType = normalizeEntryType(source.entry_type, source.membership_id ? "member" : "enemy");
  const hpMax = Math.max(0, safeNumber(source.hp_max ?? source.max_hp, 0));
  const hpCurrent = Math.max(0, safeNumber(source.hp_current ?? source.hp, hpMax));
  const temporaryHp = Math.max(0, safeNumber(source.temp_hp ?? source.temporary_hp, 0));
  const speed = Math.max(0, safeNumber(source.speed ?? source.walk_speed, 30));
  const entityKind = displayText(source.entity_kind || (entryType === "enemy" ? "enemy" : "player"), "player");
  const status = deriveCombatStatus({
    entryType,
    entityKind,
    hpCurrent: hpMax > 0 ? Math.min(hpCurrent, hpMax) : hpCurrent,
    hpMax,
    rawStatus: source.status,
  });
  const abilities = normalizeAbilities(source.abilities || source.stats || source.характеристики);

  return {
    // Сохраняем неизвестные поля источника. LSS и Бестиарий постепенно расширяют
    // боевой профиль, поэтому нормализация не должна молча выбрасывать новые данные.
    ...source,
    entry_id: entryId,
    entry_type: entryType,
    membership_id: String(source.membership_id || ""),
    user_id: String(source.user_id || ""),
    selected_character_id: String(source.selected_character_id || ""),
    name: displayText(source.name, `Участник ${index + 1}`),
    role_in_table: displayText(source.role_in_table, "player"),
    entity_kind: entityKind,
    hp_current: hpMax > 0 ? Math.min(hpCurrent, hpMax) : hpCurrent,
    hp_max: hpMax,
    temp_hp: temporaryHp,
    ac: Math.max(0, safeNumber(source.ac ?? source.armor_class, 0)),
    initiative: safeNumber(source.initiative, 0),
    speed,
    status,
    notes: displayText(source.notes, ""),
    source: displayText(source.source, "table"),
    source_kind: displayText(source.source_kind || source.sourceKind, ""),
    bestiary_id: displayText(source.bestiary_id || source.bestiaryId, ""),
    bestiary_summary: source.bestiary_summary || source.bestiarySummary || null,
    bestiary_contract_version: Math.max(0, safeNumber(source.bestiary_contract_version ?? source.bestiary_compiled?.version, 0)),
    bestiary_compiled: source.bestiary_compiled && typeof source.bestiary_compiled === "object"
      ? { ...source.bestiary_compiled }
      : source.bestiary_summary?.compiled && typeof source.bestiary_summary.compiled === "object"
        ? { ...source.bestiary_summary.compiled }
        : {},
    bonus_actions: safeArray(source.bonus_actions || source.bestiary_summary?.bonus_actions),
    reactions: safeArray(source.reactions || source.bestiary_summary?.reactions),
    legendary_actions: safeArray(source.legendary_actions || source.bestiary_summary?.legendary_actions),
    mythic_actions: safeArray(source.mythic_actions || source.bestiary_summary?.mythic_actions),
    lair_actions: safeArray(source.lair_actions || source.bestiary_summary?.lair_actions),
    multiattacks: safeArray(source.multiattacks || source.bestiary_summary?.multiattacks),
    monster_resources: safeArray(source.monster_resources || source.bestiary_summary?.resources || source.bestiary_compiled?.resources),
    monster_resources_by_id: source.monster_resources_by_id && typeof source.monster_resources_by_id === "object"
      ? { ...source.monster_resources_by_id }
      : {},
    legendary_action_points: source.legendary_action_points && typeof source.legendary_action_points === "object"
      ? { ...source.legendary_action_points }
      : null,
    condition_immunities: safeArray(source.condition_immunities || source.bestiary_summary?.condition_immunities),
    snapshot: source.snapshot || null,
    items: safeArray(source.items || source.equipment),
    buffs: safeArray(source.buffs || source.effects),
    turn_flags: source.turn_flags && typeof source.turn_flags === "object" ? { ...source.turn_flags } : {},
    portrait_url: displayText(source.portrait_url || source.avatar_url, ""),
    level: Math.max(0, safeNumber(source.level, 0)),
    class_name: displayText(source.class_name || source.class, ""),
    race: displayText(source.race || source.species, ""),
    attacks: safeArray(source.attacks || source.actions),
    spells: safeArray(source.spells),
    spell_slots: safeArray(source.spell_slots || source.spellSlots),
    spell_slot_pools: safeArray(source.spell_slot_pools || source.spellSlotPools || source.spellcasting?.pools),
    pact_magic: source.pact_magic && typeof source.pact_magic === "object"
      ? { ...source.pact_magic }
      : source.spellcasting?.pact_magic && typeof source.spellcasting.pact_magic === "object"
        ? { ...source.spellcasting.pact_magic }
        : null,
    spellcasting: source.spellcasting && typeof source.spellcasting === "object" ? { ...source.spellcasting } : {},
    spellcasting_profiles: safeArray(source.spellcasting_profiles || source.spellcastingProfiles || source.spellcasting?.classes),
    class_progression: safeArray(source.class_progression || source.classProgression),
    class_resources: safeArray(source.class_resources || source.classResources || source.combat_profile?.resources),
    class_resources_by_class: source.class_resources_by_class && typeof source.class_resources_by_class === "object"
      ? { ...source.class_resources_by_class }
      : source.combat_profile?.resources_by_class && typeof source.combat_profile.resources_by_class === "object"
        ? { ...source.combat_profile.resources_by_class }
        : {},
    features: safeArray(source.features || source.traits || source.abilities_list),
    saves: source.saves && typeof source.saves === "object" ? { ...source.saves } : {},
    skills: source.skills && typeof source.skills === "object" ? { ...source.skills } : {},
    proficiency_bonus: Math.max(0, safeNumber(source.proficiency_bonus ?? source.proficiency, 0)),
    sheet: source.sheet && typeof source.sheet === "object" ? source.sheet : {},
    inventory: safeArray(source.inventory || source.items),
    equipped_items: safeArray(source.equipped_items || source.equippedItems),
    combat_profile: source.combat_profile && typeof source.combat_profile === "object" ? { ...source.combat_profile } : {},
    debuffs: safeArray(source.debuffs),
    conditions: safeArray(source.conditions || source.effects || source.statuses),
    abilities,
    resistances: safeArray(source.resistances),
    vulnerabilities: safeArray(source.vulnerabilities),
    immunities: safeArray(source.immunities),
    concentration: source.concentration && typeof source.concentration === "object" ? { ...source.concentration } : null,
    scene_state: source.scene_state && typeof source.scene_state === "object" ? { ...source.scene_state } : {},
    size: displayText(source.size || source.size_category || source.creature_size, "medium"),
    reach: displayText(source.reach || source.melee_reach, ""),
    senses: source.senses && typeof source.senses === "object"
      ? { ...source.senses }
      : displayText(source.senses || source.sense, ""),
    faction_id: displayText(source.faction_id || source.faction, ""),
    controller_id: displayText(source.controller_id || source.controller, ""),
    disposition: displayText(source.disposition || source.attitude, ""),
    turn_resources: normalizeTurnResources(source, speed),
  };
}

export function normalizeCombatLogEntry(entry, index = 0) {
  const source = entry && typeof entry === "object" ? entry : {};
  const eventType = normalizeEventType(source.event_type || source.type);

  return {
    // Не обрезаем подробный результат после перерисовки: target_results,
    // attack_results, формулы, уровни каста и служебные идентификаторы нужны журналу.
    ...source,
    id: String(source.id || `combat-log-${index}`),
    entry_id: String(source.entry_id || "").trim(),
    target_entry_id: String(source.target_entry_id || "").trim(),
    actor_name: displayText(source.actor_name, "Система"),
    target_name: displayText(source.target_name, ""),
    type: eventType,
    event_type: eventType,
    dice: displayText(source.dice, ""),
    modifier: safeNumber(source.modifier, 0),
    roll_total: safeNumber(source.roll_total, 0),
    damage: safeNumber(source.damage, 0),
    damage_type: displayText(source.damage_type, ""),
    outcome: displayText(source.outcome, ""),
    visibility: normalizeScope(source.visibility),
    round: Math.max(1, safeNumber(source.round, 1)),
    reason: displayText(source.reason, ""),
    text: displayText(source.text, ""),
    created_at: source.created_at || source.at || new Date().toISOString(),
  };
}

export function normalizeCombatState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const entries = safeArray(source.entries).map((entry, index) => normalizeCombatEntry(entry, index));
  const rawTurn = Math.max(0, safeNumber(source.turn_index, 0));
  const activeEntryId = displayText(source.current_entry_id || entries[rawTurn]?.entry_id, "");
  const sortedEntries = entries.slice().sort((a, b) => safeNumber(b.initiative, 0) - safeNumber(a.initiative, 0));
  const sortedTurnIndex = activeEntryId
    ? sortedEntries.findIndex((entry) => String(entry.entry_id) === String(activeEntryId))
    : -1;

  return {
    // Сцена, выбранная цель, last_roll и будущие поля контракта остаются в состоянии.
    ...source,
    active: Boolean(source.active),
    round: Math.max(1, safeNumber(source.round, 1)),
    turn_index: sortedEntries.length
      ? sortedTurnIndex >= 0
        ? sortedTurnIndex
        : Math.min(rawTurn, sortedEntries.length - 1)
      : 0,
    current_entry_id: sortedEntries[sortedTurnIndex >= 0 ? sortedTurnIndex : Math.min(rawTurn, Math.max(0, sortedEntries.length - 1))]?.entry_id || "",
    target_entry_id: displayText(source.target_entry_id || source.selected_target_entry_id, ""),
    scene: source.scene && typeof source.scene === "object"
      ? { ...source.scene }
      : source.scene_state && typeof source.scene_state === "object"
        ? { ...source.scene_state }
        : {},
    environment: source.environment && typeof source.environment === "object" ? { ...source.environment } : {},
    last_roll: source.last_roll && typeof source.last_roll === "object" ? { ...source.last_roll } : null,
    updated_at: source.updated_at || new Date().toISOString(),
    entries: sortedEntries,
    log: safeArray(source.log).map((entry, index) => normalizeCombatLogEntry(entry, index)),
  };
}

function findNextEligibleTurnIndex(combat, startIndex = 0) {
  const entries = safeArray(combat?.entries);
  if (!entries.length) return { index: 0, roundDelta: 0, skippedIds: [] };
  const normalizedStart = Math.max(0, safeNumber(startIndex, 0));
  const skippedIds = [];

  for (let step = 0; step < entries.length; step += 1) {
    const rawIndex = normalizedStart + step;
    const index = rawIndex % entries.length;
    const entry = entries[index];
    if (isTurnEligible(entry)) {
      return { index, roundDelta: rawIndex >= entries.length ? 1 : 0, skippedIds };
    }
    if (entry?.entry_id) skippedIds.push(entry.entry_id);
  }

  return { index: Math.min(normalizedStart, entries.length - 1), roundDelta: 0, skippedIds };
}

function getCurrentTurnIndex(combat) {
  const entries = safeArray(combat?.entries);
  if (!entries.length) return 0;
  const rawIndex = Math.min(Math.max(0, safeNumber(combat?.turn_index, 0)), entries.length - 1);
  return findNextEligibleTurnIndex(combat, rawIndex).index;
}

function getCurrentTurnEntry(combat) {
  const entries = safeArray(combat?.entries);
  if (!entries.length) return null;
  return entries[getCurrentTurnIndex(combat)] || entries[0] || null;
}

function getEntryById(combat, entryId) {
  const id = String(entryId || "").trim();
  return safeArray(combat?.entries).find((entry) => String(entry.entry_id) === id) || null;
}

function getSuggestedTarget(combat, current) {
  const entries = safeArray(combat?.entries);
  const selectedTarget = getEntryById(combat, combat?.target_entry_id || combat?.selected_target_entry_id);
  if (selectedTarget && selectedTarget.entry_id !== current?.entry_id) return selectedTarget;
  const latestTargetId = safeArray(combat?.log).slice().reverse().find((entry) => entry?.target_entry_id)?.target_entry_id || "";
  const latestTarget = getEntryById(combat, latestTargetId);
  if (latestTarget) return latestTarget;
  const currentKind = String(current?.entity_kind || current?.entry_type || "").toLowerCase();
  const target = entries.find((entry) => {
    if (entry.entry_id === current?.entry_id) return false;
    const kind = String(entry.entity_kind || entry.entry_type || "").toLowerCase();
    if (currentKind === "enemy") return kind !== "enemy";
    return kind === "enemy" || entry.entry_type === "enemy";
  });
  return target || entries.find((entry) => entry.entry_id !== current?.entry_id) || current || null;
}

function getStatusMeta(status) {
  const raw = String(status || "ready").trim().toLowerCase();
  if (["dead", "killed", "defeated"].includes(raw)) return { label: "Выбыл", className: "is-dead" };
  if (["down", "unconscious", "dying"].includes(raw)) return { label: "Без сознания", className: "is-down" };
  if (["hidden", "stealthed"].includes(raw)) return { label: "Скрыт", className: "is-hidden" };
  if (["hostile", "enemy"].includes(raw)) return { label: "Враг", className: "is-hostile" };
  if (["done", "spent", "acted"].includes(raw)) return { label: "Ход завершён", className: "is-spent" };
  return { label: raw && raw !== "ready" ? raw : "Готов", className: "is-ready" };
}

function normalizeCombatDisposition(entry = {}) {
  const explicit = String(entry?.disposition || entry?.attitude || "").trim().toLowerCase();
  if (["hostile", "enemy", "враг", "враждебный"].includes(explicit)) return "hostile";
  if (["ally", "friendly", "friend", "союзник", "дружественный"].includes(explicit)) return "ally";
  if (["neutral", "нейтральный"].includes(explicit)) return "neutral";

  const kind = String(entry?.entity_kind || entry?.entry_type || entry?.source_kind || "").trim().toLowerCase();
  if (["enemy", "monster", "hostile", "враг", "монстр"].includes(kind)) return "hostile";
  if (["ally", "companion", "player", "character", "pc", "союзник", "персонаж"].includes(kind)) return "ally";
  return "neutral";
}

function getDispositionClass(entry = {}) {
  const disposition = normalizeCombatDisposition(entry);
  if (disposition === "hostile") return "is-hostile";
  if (disposition === "ally") return "is-ally";
  return "is-neutral";
}

function isHostileEntry(entry = {}) {
  return normalizeCombatDisposition(entry) === "hostile";
}

function normalizeCombatMechanicKey(key = "") {
  const raw = String(key || "").trim().toLowerCase();
  return COMBAT_MECHANIC_ALIASES[raw] || raw;
}

function getLocalCombatMechanicTooltip(key = "") {
  return COMBAT_MECHANICS_LOCAL[normalizeCombatMechanicKey(key)] || null;
}

function renderMechanicHelp(key, label = "Что это?") {
  const normalizedKey = normalizeCombatMechanicKey(key);
  return `<button class="combat-mechanic-help" type="button" data-combat-action="show-mechanic" data-combat-mechanic-key="${escapeHtml(normalizedKey)}" aria-label="Объяснить механику: ${escapeHtml(normalizedKey)}" title="Открыть объяснение механики">${escapeHtml(label)}</button>`;
}

function getEntityKindLabel(entry) {
  const disposition = normalizeCombatDisposition(entry);
  if (disposition === "hostile") return "Враг";
  if (disposition === "ally" && String(entry?.entity_kind || entry?.entry_type || "").toLowerCase() === "npc") return "Союзный NPC";
  const raw = String(entry?.entity_kind || entry?.entry_type || "player").trim().toLowerCase();
  if (raw === "npc") return "NPC";
  if (raw === "gm") return "GM";
  if (raw === "ally") return "Союзник";
  return "Игрок";
}

function renderPortrait(entry, className = "combat-portrait") {
  const name = String(entry?.name || "?").trim();
  if (entry?.portrait_url) {
    return `<img src="${escapeHtml(entry.portrait_url)}" alt="${escapeHtml(name)}" class="${className}__img">`;
  }
  return `<span class="${className}__fallback">${escapeHtml((name || "?").slice(0, 1).toUpperCase())}</span>`;
}

function renderHpMeter(entry, className = "combat-hp-meter") {
  const hpMax = Math.max(0, safeNumber(entry?.hp_max, 0));
  const hpCurrent = Math.max(0, safeNumber(entry?.hp_current, 0));
  const hpTemp = Math.max(0, safeNumber(entry?.hp_temp ?? entry?.temp_hp ?? entry?.temporary_hp, 0));
  const pct = hpMax > 0 ? Math.max(0, Math.min(100, Math.round((hpCurrent / hpMax) * 100))) : 0;
  const state = hpCurrent <= 0 ? "dead" : pct <= 30 ? "critical" : pct <= 60 ? "wounded" : "healthy";
  const disposition = normalizeCombatDisposition(entry);
  const sideClass = getDispositionClass(entry);

  // Цвет полосы показывает сторону существа, а не только процент здоровья.
  // Враг остаётся красным при полном HP; тяжёлое ранение меняет яркость, но не команду.
  let fill = "#3f9b68";
  if (state === "dead") fill = "#69707a";
  else if (disposition === "hostile") fill = state === "critical" ? "#8f2f35" : state === "wounded" ? "#b74246" : "#d95757";
  else if (disposition === "neutral") fill = state === "critical" ? "#9c7330" : state === "wounded" ? "#b88937" : "#c9a43b";
  else if (state === "critical") fill = "#b94a48";
  else if (state === "wounded") fill = "#c9a43b";

  return `
    <div class="${className} ${className}--${state} ${sideClass}" data-hp-disposition="${escapeHtml(disposition)}" aria-label="HP ${escapeHtml(String(hpCurrent))}/${escapeHtml(String(hpMax))}${hpTemp ? ` +${escapeHtml(String(hpTemp))} временных` : ""}" style="position:relative;overflow:hidden;min-height:18px;border-radius:999px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12)">
      <span class="${className}__fill" style="display:block;width:${escapeHtml(String(pct))}%;min-height:18px;background:${fill};transition:width .2s ease"></span>
      <strong class="${className}__label" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:11px;line-height:1;text-shadow:0 1px 2px #000">${escapeHtml(String(hpCurrent))}/${escapeHtml(String(hpMax))}${hpTemp ? ` <em style="font-style:normal;color:#7dd9ff">+${escapeHtml(String(hpTemp))}</em>` : ""}</strong>
    </div>
  `;
}

function getLogTone(entry) {
  const type = normalizeEventType(entry?.event_type || entry?.type);
  if (["damage", "attack", "move"].includes(type)) return "combat";
  if (type === "heal") return "heal";
  if (type === "effect") return "effect";
  if (["save", "roll"].includes(type)) return "dice";
  if (["turn", "round", "sync", "spawn"].includes(type)) return "system";
  return "note";
}

function getLogBucket(entry) {
  const type = normalizeEventType(entry?.event_type || entry?.type);
  if (type === "move") return "move";
  if (type === "attack") return "attack";
  if (type === "spell") return "spell";
  if (type === "damage" || type === "heal") return "hp";
  if (type === "effect") return "effect";
  if (type === "save" || type === "check" || type === "roll") return "dice";
  if (type === "turn" || type === "round" || type === "sync" || type === "spawn") return "system";
  return "note";
}

function isLogVisible(entry, filter = "all", hideSecondary = false) {
  const bucket = getLogBucket(entry);
  if (hideSecondary && ["system", "note"].includes(bucket)) return false;
  if (filter === "all") return true;
  if (filter === "combat") return ["move", "attack", "spell", "hp", "effect", "dice"].includes(bucket);
  return bucket === filter;
}

function getLogIcon(entry) {
  const type = normalizeEventType(entry?.event_type || entry?.type);
  if (type === "attack") return "⚔";
  if (type === "spell") return "✦";
  if (type === "damage") return "🔥";
  if (type === "heal") return "✚";
  if (type === "move") return "➜";
  if (type === "save") return "🛡";
  if (type === "effect") return "✦";
  if (type === "check") return "◇";
  if (type === "roll") return "◆";
  if (type === "turn") return "➜";
  if (type === "round") return "◎";
  return "✎";
}

function getLogHeadline(entry) {
  const type = normalizeEventType(entry?.event_type || entry?.type);
  const actor = displayText(entry?.actor_name, "Участник");
  const target = displayText(entry?.target_name, "цель");
  if (entry?.text) return displayText(entry.text, "Событие боя");
  if (type === "turn") return `Ход: ${actor}`;
  if (type === "round") return `Раунд ${entry?.round || 1}`;
  if (type === "save") return `${actor} делает спасбросок`;
  if (type === "check") return `${actor} проходит проверку`;
  if (type === "spell") return `${actor} творит заклинание`;
  if (type === "move") return `${actor} перемещается`;
  if (type === "attack") return `${actor} атакует ${target}`;
  if (type === "damage") return `${displayText(entry?.target_name || entry?.actor_name, "Цель")} получает урон`;
  if (type === "heal") return `${actor} лечит ${target}`;
  if (type === "effect") return `${displayText(entry?.target_name || entry?.actor_name, "Цель")} получает эффект`;
  if (type === "roll") return `${actor} бросает ${displayText(entry?.dice, "куб")}`;
  return displayText(entry?.reason, "Событие боя");
}

function getOutcomeLabel(entry) {
  const outcome = String(entry?.outcome || "").trim();
  if (outcome) return outcome;
  const type = normalizeEventType(entry?.event_type || entry?.type);
  if (type === "heal" && Number(entry?.damage || 0) > 0) return `Исцелено ${entry.damage}`;
  if ((type === "damage" || type === "effect") && Number(entry?.damage || 0) > 0) {
    return `${entry.damage}${entry?.damage_type ? ` ${entry.damage_type}` : ""}`;
  }
  if (Number.isFinite(Number(entry?.roll_total)) && Number(entry.roll_total) > 0) return String(entry.roll_total);
  return "";
}

function renderEmptyCombat(canManage = false) {
  return `
    <div class="combat-module combat-ref combat-ref-empty" data-combat-module="${COMBAT_MODULE_VERSION}">
      <section class="combat-ref-empty-card">
        <div class="combat-ref-kicker">Боевой модуль</div>
        <h3>Бой ещё не собран</h3>
        <p>Выбери персонажей из стола, добавь монстров из Бестиария и запусти инициативу. Боевой экран сохранит журнал, броски, состояния и порядок ходов.</p>
        <div class="combat-ref-empty-grid">
          <div><strong>1</strong><span>Игроки из LSS</span></div>
          <div><strong>2</strong><span>Монстры из Бестиария</span></div>
          <div><strong>3</strong><span>Инициатива и лог</span></div>
        </div>
        ${canManage ? `<div class="combat-ref-empty-note">GM может добавить врагов в панели Master Room рядом с этим экраном.</div>` : `<div class="combat-ref-empty-note">Игрок увидит бой, когда мастер запустит сцену.</div>`}
      </section>
    </div>
  `;
}

function renderInitiativeTrack(combat, canManage) {
  const current = getCurrentTurnEntry(combat);
  const currentIndex = getCurrentTurnIndex(combat);
  const currentId = current?.entry_id || "";
  const entries = safeArray(combat.entries);

  if (!entries.length) return `<div class="combat-ref-initiative combat-ref-initiative-empty">Нет участников инициативы.</div>`;

  return `
    <section class="combat-ref-initiative-shell" data-combat-region="initiative">
      <button class="combat-ref-initiative-arrow" type="button" aria-label="Назад" disabled>‹</button>
      <div class="combat-ref-initiative-track">
        ${entries.map((entry, index) => {
          const active = entry.entry_id === currentId;
          const spent = index < currentIndex;
          const status = getStatusMeta(entry.status);
          const defeated = isDeadEnemy(entry);
          return `
            <button
              type="button"
              class="combat-ref-init-card ${getDispositionClass(entry)} ${active ? "is-active" : ""} ${spent ? "is-spent" : ""} ${defeated ? "is-defeated" : ""} ${escapeHtml(status.className)}"
              data-combat-action="focus-turn"
              data-combat-turn-index="${escapeHtml(String(index))}"
              ${canManage ? "" : "disabled"}
            >
              <span class="combat-ref-init-portrait">${renderPortrait(entry, "combat-ref-init-portrait")}</span>
              <span class="combat-ref-init-score">${defeated ? "✕" : escapeHtml(String(entry.initiative || 0))}</span>
              <span class="combat-ref-init-name">${escapeHtml(clampText(entry.name, 22))}</span>
            </button>
          `;
        }).join("")}
      </div>
      <button class="combat-ref-initiative-arrow" type="button" aria-label="Вперёд" disabled>›</button>
    </section>
  `;
}

function getResourceAvailability(resources, key) {
  const data = resources && typeof resources === "object" ? resources : {};
  if (key === "movement") return safeNumber(data.movement_remaining, 0) > 0;
  if (key === "action") return Boolean(data.action_available);
  if (key === "bonus_action") return Boolean(data.bonus_action_available);
  if (key === "reaction") return Boolean(data.reaction_available);
  if (key === "free_action") return Boolean(data.free_action_available);
  if (key === "object_interaction") return Boolean(data.object_interaction_available);
  return true;
}

function renderTurnResources(entry, compact = false) {
  const resources = normalizeTurnResources(entry || {}, safeNumber(entry?.speed, 30));
  const chips = [
    { key: "movement", icon: "⇢", label: "Движение", mechanic: "movement-speed", value: `${resources.movement_remaining}/${resources.movement_total} фт.` },
    { key: "action", icon: "●", label: "Действие", mechanic: "action", value: resources.action_available ? "доступно" : "потрачено" },
    { key: "bonus_action", icon: "◆", label: "Бонус", mechanic: "bonus-action", value: resources.bonus_action_available ? "доступно" : "потрачено" },
    { key: "reaction", icon: "↶", label: "Реакция", mechanic: "reaction", value: resources.reaction_available ? "доступна" : "потрачена" },
    { key: "object_interaction", icon: "○", label: "Предмет", mechanic: "object-interaction", value: resources.object_interaction_available ? "доступно" : "потрачено" },
  ];

  return `
    <div class="combat-ref-turn-resources" title="Ресурсы текущего хода. Потраченные ресурсы становятся серыми и недоступными для выполнения.">
      ${chips.map((chip) => {
        const ready = getResourceAvailability(resources, chip.key);
        return `
          <span class="combat-ref-turn-resource ${ready ? "is-ready" : "is-spent"}" data-turn-resource="${escapeHtml(chip.key)}" title="${escapeHtml(chip.value)}">
            <b aria-hidden="true">${escapeHtml(chip.icon)}</b>
            <strong>${escapeHtml(chip.label)} ${compact ? "" : renderMechanicHelp(chip.mechanic, "?")}</strong>
            ${!compact || chip.key === "movement" ? `<em>${escapeHtml(chip.value)}</em>` : `<span class="combat-board-resource-status" aria-label="${escapeHtml(chip.value)}">${ready ? "✓" : "×"}</span>`}
          </span>
        `;
      }).join("")}
    </div>
  `;
}

function renderCombatEndTurn(combat, canManage) {
  const next = findNextEligibleTurnIndex(combat, getCurrentTurnIndex(combat) + 1);
  const skipped = next.skippedIds.length ? ` • пропуск: ${next.skippedIds.length}` : "";
  const label = canManage ? `Завершить ход${skipped}` : "Передать ход";
  return `<button class="btn ${canManage ? "btn-primary" : ""} combat-ref-end-turn" type="button" data-combat-action="next-turn" data-combat-next-index="${escapeHtml(String(next.index))}" data-combat-round-delta="${escapeHtml(String(next.roundDelta))}" data-combat-skipped-ids="${escapeHtml(next.skippedIds.join(","))}">${escapeHtml(label)}</button>`;
}

function renderCurrentTurnBanner(current, target, combat, canManage) {
  if (!current) {
    return `
      <section class="combat-ref-turn-banner combat-ref-turn-banner-empty">
        <div class="combat-ref-kicker">Текущий ход</div>
        <h3>Нет активного участника</h3>
      </section>
    `;
  }

  return `
    <section class="combat-ref-turn-banner ${getDispositionClass(current)}" data-combat-region="turn">
      <div class="combat-ref-turn-actor">
        <div class="combat-ref-turn-portrait">${renderPortrait(current, "combat-ref-turn-portrait")}</div>
        <div class="combat-ref-turn-copy">
          <div class="combat-ref-kicker">Текущий ход</div>
          <h3>${escapeHtml(current.name)}</h3>
          <div class="combat-ref-turn-meta">
            <span>${escapeHtml(getEntityKindLabel(current))}</span>
            ${current.class_name ? `<span>${escapeHtml(current.class_name)}</span>` : ""}
            ${current.level ? `<span>${escapeHtml(String(current.level))} ур.</span>` : ""}
            ${current.race ? `<span>${escapeHtml(current.race)}</span>` : ""}
          </div>
          ${renderHpMeter(current, "combat-ref-hp-meter")}
          ${renderTurnResources(current)}
        </div>
      </div>
      <div class="combat-ref-turn-stats">
        <div><span>КД</span><strong>${escapeHtml(String(current.ac || 0))}</strong></div>
        <div><span>ХП</span><strong>${escapeHtml(String(current.hp_current || 0))}/${escapeHtml(String(current.hp_max || 0))}</strong></div>
        <div><span>Скорость</span><strong>${escapeHtml(String(current.speed || 30))} фт.</strong></div>
      </div>
      <div class="combat-ref-turn-target">
        <span>Цель</span>
        <strong>${escapeHtml(target?.name || "Не выбрана")}</strong>
        <small>${target ? `КД ${escapeHtml(String(target.ac || 0))} • ${escapeHtml(String(target.hp_current || 0))}/${escapeHtml(String(target.hp_max || 0))} HP` : "Выбери цель в панели действий"}</small>
      </div>
      ${renderCombatEndTurn(combat, canManage)}
    </section>
  `;
}

function getActionPreset(keyOrEvent) {
  const raw = String(keyOrEvent || "").trim().toLowerCase();
  return ACTION_PRESETS.find((item) => item.key === raw || item.eventType === raw) || ACTION_PRESETS[0];
}

function renderAbilityOptions(selected = "") {
  const value = String(selected || "").trim().toLowerCase();
  return ABILITY_OPTIONS.map(([key, label]) => `<option value="${escapeHtml(key)}" ${value === key ? "selected" : ""}>${escapeHtml(label)}</option>`).join("");
}

function formatDiceWithModifier(dice, modifier) {
  const base = String(dice || "d20").trim() || "d20";
  const mod = safeNumber(modifier, 0);
  if (!mod) return base;
  return `${base}${mod > 0 ? "+" : ""}${mod}`;
}


function pickFirstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== "");
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSignedNumber(value, fallback = 0) {
  const text = String(value ?? "").replace("−", "-").trim();
  const match = text.match(/[+-]?\d+/);
  return match ? safeNumber(match[0], fallback) : fallback;
}

function normalizeDamageType(value) {
  const text = displayText(value, "").toLowerCase();
  const dictionary = [
    "рубящий", "колющий", "дробящий", "огонь", "холод", "кислота", "яд", "молния", "электричество",
    "звук", "силовой", "некротический", "излучение", "психический", "гром", "slashing", "piercing",
    "bludgeoning", "fire", "cold", "acid", "poison", "lightning", "thunder", "force", "necrotic", "radiant", "psychic",
  ];
  return dictionary.find((item) => text.includes(item)) || displayText(value, "");
}

function parseAttackFromText(textValue = "", fallbackName = "Атака") {
  const text = stripHtml(textValue);
  const attackBonusMatch = text.match(/([+−-]\s*\d+)\s*(?:к\s*попаданию|попадани|to\s*hit|hit)/i)
    || text.match(/(?:атака|attack|бонус)[^+−-]{0,28}([+−-]\s*\d+)/i)
    || text.match(/([+−-]\s*\d+)/);
  const damageMatch = text.match(/(\d+d\d+(?:\s*[+−-]\s*\d+)?)/i);
  const name = text.split(/[:—–-]/)[0]?.trim();
  const afterDamage = damageMatch ? text.slice(damageMatch.index + damageMatch[0].length, damageMatch.index + damageMatch[0].length + 48) : "";
  return {
    name: clampText(name || fallbackName, 52),
    attack_bonus: attackBonusMatch ? parseSignedNumber(attackBonusMatch[1] || attackBonusMatch[0], 0) : 0,
    damage_dice: damageMatch ? damageMatch[1].replace(/\s+/g, "") : "",
    damage_type: normalizeDamageType(afterDamage),
    source_text: text,
  };
}

function normalizeAttackOption(raw, index = 0) {
  const item = raw && typeof raw === "object" ? raw : {};
  const text = typeof raw === "string" ? raw : displayText(item.text || item.description || item.desc || item.action_text || item.summary || item.value || item.name || item.title, "");
  const parsed = parseAttackFromText(text, `Атака ${index + 1}`);
  const name = displayText(pickFirstDefined(item.name, item.title, item.label, item.attack_name, parsed.name), parsed.name || `Атака ${index + 1}`);
  const attackBonus = safeNumber(pickFirstDefined(item.attack_bonus, item.to_hit, item.hit_bonus, item.bonus, parsed.attack_bonus), parsed.attack_bonus || 0);
  const damageDice = displayText(pickFirstDefined(item.damage_dice, item.damage_roll, item.damage, item.roll, parsed.damage_dice), parsed.damage_dice || "").replace(/\s+/g, "");
  const damageType = displayText(pickFirstDefined(item.damage_type, item.type, parsed.damage_type), parsed.damage_type || "");
  const damageParts = safeArray(item.damage_parts || item.damage).map((part, partIndex) => {
    const source = part && typeof part === "object" ? part : {};
    const dice = displayText(source.dice || source.damage_dice || source.roll || (partIndex === 0 ? damageDice : ""), "").replace(/\s+/g, "");
    return {
      dice,
      average: Math.max(0, safeNumber(source.average ?? source.avg, 0)),
      type: displayText(source.type || source.damage_type || (partIndex === 0 ? damageType : ""), ""),
    };
  }).filter((part) => part.dice || part.average || part.type);
  if (!damageParts.length && (damageDice || damageType)) damageParts.push({ dice: damageDice, average: 0, type: damageType });
  const range = displayText(pickFirstDefined(item.range, item.attack_range, item.distance, item.range_text), "");
  const reachMatch = `${displayText(item.reach || item.melee_reach, "")} ${text}`.match(/(?:досягаемость|reach)\s*[:—-]?\s*(\d+)\s*(?:фт|фут|feet|ft)/i);
  const reachFt = Math.max(0, safeNumber(item.reach_ft ?? item.melee_reach_ft ?? reachMatch?.[1], 0));
  const attackType = displayText(item.attack_type || item.kind || item.mode, /дальн|ranged/i.test(`${range} ${text}`) ? "ranged" : "melee");

  return {
    id: displayText(item.id || item.slug || name, `attack-${index}`),
    name: clampText(name, 54),
    attack_bonus: attackBonus,
    damage_dice: damageDice,
    damage_type: damageType,
    damage_parts: damageParts,
    range,
    reach_ft: reachFt,
    attack_type: attackType,
    source_text: text || parsed.source_text || "",
  };
}

function isPlausibleAttackOption(item) {
  const name = displayText(item?.name, "");
  const text = `${name} ${displayText(item?.source_text, "")}`.toLowerCase();
  const dice = displayText(item?.damage_dice, "").replace(/\s+/g, "");
  if (!name || name === "[object Object]" || /\{\s*["']/.test(name) || name.length > 84) return false;
  if (dice && !/^\d+d\d+(?:[+−-]\d+)?$/i.test(dice)) return false;
  const mechanical = Boolean(dice) || Number(item?.attack_bonus) !== 0;
  const vocabulary = /(атака|оруж|меч|лук|арбалет|копь|кинжал|топор|булав|когт|укус|щупаль|удар|выстрел|attack|melee|ranged|weapon|claw|bite|slam|bow)/i.test(text);
  return mechanical || vocabulary;
}

function getEntryAttacks(entry) {
  const source = entry && typeof entry === "object" ? entry : {};
  const raw = [
    ...safeArray(source.attacks),
    ...safeArray(source.actions),
    ...safeArray(source.combat_profile?.attacks),
    ...safeArray(source.snapshot?.attacks),
    ...safeArray(source.snapshot?.actions),
    ...safeArray(source.bestiary_summary?.attacks),
    ...safeArray(source.bestiary_summary?.actions),
  ];
  const options = raw
    .map((item, index) => normalizeAttackOption(item, index))
    .filter(isPlausibleAttackOption);
  const seen = new Set();
  return options.filter((item) => {
    const key = `${item.name}|${item.attack_bonus}|${item.damage_dice}|${item.damage_type}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 16);
}


// ------------------------------------------------------------
// BESTIARY COMBAT CONTRACT
// ------------------------------------------------------------
// Master Room v25 уже компилирует статблок в единый контракт. Здесь мы только
// нормализуем его для UI и исполнения, не пытаясь повторно парсить исходный HTML.

function isMonsterCombatEntry(entry = {}) {
  const kind = String(entry?.entity_kind || entry?.entry_type || "").toLowerCase();
  return Boolean(
    ["enemy", "monster", "hostile"].includes(kind)
    || entry?.bestiary_id
    || entry?.bestiary_compiled?.schema === "dnd-trader.bestiary-combat-contract"
    || safeArray(entry?.monster_resources).length
  );
}

function encodeCombatTemplatePayload(value = {}) {
  try { return encodeURIComponent(JSON.stringify(value)); } catch (_error) { return ""; }
}

function decodeCombatTemplatePayload(value = "") {
  try {
    const parsed = JSON.parse(decodeURIComponent(String(value || "")));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_error) {
    return null;
  }
}

function normalizeMonsterResource(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const maxNumber = Number(source.max ?? source.total);
  const max = Number.isFinite(maxNumber) ? Math.max(0, maxNumber) : null;
  const currentNumber = Number(source.current ?? source.remaining);
  const current = max === null
    ? (Number.isFinite(currentNumber) ? Math.max(0, currentNumber) : null)
    : Math.max(0, Math.min(max, Number.isFinite(currentNumber) ? currentNumber : max));
  const kind = displayText(source.kind || source.type, "unlimited");
  return {
    ...source,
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
    costs: source.costs && typeof source.costs === "object" ? { ...source.costs } : {},
  };
}

function getEntryMonsterResources(entry = {}) {
  const compiled = entry?.bestiary_compiled && typeof entry.bestiary_compiled === "object" ? entry.bestiary_compiled : {};
  const raw = safeArray(entry?.monster_resources).length
    ? safeArray(entry.monster_resources)
    : safeArray(compiled.resources || entry?.bestiary_summary?.resources);
  return raw.map(normalizeMonsterResource);
}

function normalizeMonsterActionOption(raw = {}, index = 0, section = "actions") {
  const source = raw && typeof raw === "object" ? raw : {};
  const saveSource = source.save && typeof source.save === "object"
    ? source.save
    : source.save_dc && typeof source.save_dc === "object"
      ? source.save_dc
      : {};
  const targeting = source.targeting && typeof source.targeting === "object" ? source.targeting : {};
  const area = targeting.area && typeof targeting.area === "object" ? targeting.area : {};
  const usage = source.usage && typeof source.usage === "object" ? source.usage : {};
  const damageParts = safeArray(source.damage_parts || source.damage).map((part, partIndex) => {
    const value = part && typeof part === "object" ? part : {};
    return {
      dice: displayText(value.dice || value.damage_dice || value.roll || (partIndex === 0 ? source.damage_dice : ""), "").replace(/\s+/g, ""),
      average: Math.max(0, safeNumber(value.average ?? value.avg, 0)),
      type: displayText(value.type || value.damage_type || (partIndex === 0 ? source.damage_type : ""), ""),
    };
  }).filter((part) => part.dice || part.average || part.type);
  if (!damageParts.length && (source.damage_dice || source.damage_type)) {
    damageParts.push({ dice: displayText(source.damage_dice, "").replace(/\s+/g, ""), average: 0, type: displayText(source.damage_type, "") });
  }
  const activation = displayText(source.activation, section === "reactions" ? "reaction" : section === "bonus_actions" ? "bonus_action" : section === "legendary_actions" ? "legendary_action" : section === "lair_actions" ? "lair_action" : section === "mythic_actions" ? "mythic_action" : "action");
  const saveDc = Math.max(0, safeNumber(saveSource.dc ?? source.save_dc?.dc ?? source.save_dc, 0));
  const saveAbility = normalizeAbilityKey(saveSource.ability || source.save_dc?.ability || "dex", "dex");
  const saveResult = saveSource.half_on_success ? "half" : saveSource.negates_on_success ? "none" : displayText(source.save_success, "none");
  const actionKind = displayText(source.action_kind, source.has_attack ? "attack" : saveDc ? "save" : "utility");
  return {
    ...source,
    id: displayText(source.id || source.slug, `${section}-${index}`),
    name: clampText(displayText(source.name || source.title || source.label, `Действие ${index + 1}`), 72),
    description: clampText(displayText(source.description || source.text || source.source_text, ""), 420),
    section,
    activation,
    action_kind: actionKind,
    automation: displayText(source.automation, "gm_confirm"),
    attack_bonus: safeNumber(source.attack_bonus, 0),
    damage_dice: displayText(source.damage_dice || damageParts[0]?.dice, "").replace(/\s+/g, ""),
    damage_type: displayText(source.damage_type || damageParts[0]?.type, ""),
    damage_parts: damageParts,
    attack_type: displayText(source.attack_type, "melee"),
    range: displayText(source.range, ""),
    reach_ft: Math.max(0, safeNumber(source.reach_ft ?? targeting.reach_ft, 0)),
    save_dc: saveDc,
    save_ability: saveAbility,
    save_result: saveResult,
    targeting: {
      ...targeting,
      area,
      target_count: Math.max(0, safeNumber(targeting.target_count, 0)),
      range_ft: Math.max(0, safeNumber(targeting.range_ft, 0)),
    },
    conditions: safeArray(source.conditions),
    resource_id: displayText(source.resource_id || usage.resource_id, ""),
    usage: {
      ...usage,
      kind: displayText(usage.kind, "unlimited"),
      resource_id: displayText(usage.resource_id || source.resource_id, ""),
      current: usage.current ?? null,
      max: usage.max ?? null,
      ready: usage.ready !== undefined ? Boolean(usage.ready) : true,
    },
    legendary_cost: Math.max(0, safeNumber(source.legendary_cost ?? usage.legendary_cost, 0)),
    multiattack_profile: source.multiattack_profile && typeof source.multiattack_profile === "object" ? { ...source.multiattack_profile } : null,
  };
}

function getEntryMonsterActionSection(entry = {}, section = "actions") {
  const compiledSections = entry?.bestiary_compiled?.sections && typeof entry.bestiary_compiled.sections === "object"
    ? entry.bestiary_compiled.sections
    : entry?.bestiary_summary?.compiled?.sections && typeof entry.bestiary_summary.compiled.sections === "object"
      ? entry.bestiary_summary.compiled.sections
      : {};
  const direct = safeArray(entry?.[section]);
  const summary = safeArray(entry?.bestiary_summary?.[section]);
  const raw = direct.length ? direct : summary.length ? summary : safeArray(compiledSections?.[section]);
  return raw.map((item, index) => normalizeMonsterActionOption(item, index, section));
}

function getEntryMonsterActions(entry = {}) {
  return {
    actions: getEntryMonsterActionSection(entry, "actions"),
    bonus_actions: getEntryMonsterActionSection(entry, "bonus_actions"),
    reactions: getEntryMonsterActionSection(entry, "reactions"),
    legendary_actions: getEntryMonsterActionSection(entry, "legendary_actions"),
    mythic_actions: getEntryMonsterActionSection(entry, "mythic_actions"),
    lair_actions: getEntryMonsterActionSection(entry, "lair_actions"),
  };
}

function getEntryMonsterMultiattacks(entry = {}) {
  const raw = safeArray(entry?.multiattacks).length
    ? safeArray(entry.multiattacks)
    : safeArray(entry?.bestiary_compiled?.multiattacks || entry?.bestiary_summary?.multiattacks);
  return raw.map((profile, index) => ({
    ...profile,
    id: displayText(profile?.id, `multiattack-${index + 1}`),
    action_id: displayText(profile?.action_id, ""),
    name: displayText(profile?.name, `Мультиатака ${index + 1}`),
    count: Math.max(2, Math.min(6, safeNumber(profile?.count, 2))),
    mode: displayText(profile?.mode, "manual"),
    sequence: safeArray(profile?.sequence),
    options: safeArray(profile?.options),
    replacements: safeArray(profile?.replacements),
    source_text: displayText(profile?.source_text, ""),
    automation: displayText(profile?.automation, "gm_confirm"),
  }));
}

function getMonsterActionResourceState(entry = {}, action = {}) {
  const resources = getEntryMonsterResources(entry);
  const usageKind = displayText(action?.usage?.kind, "unlimited");
  let resourceId = displayText(action?.resource_id || action?.usage?.resource_id, "");
  let cost = 0;
  if (action?.activation === "legendary_action") {
    resourceId = resourceId || "legendary-action-points";
    cost = Math.max(1, safeNumber(action?.legendary_cost, 1));
  } else if (action?.activation === "lair_action") {
    resourceId = resourceId || "lair-action-turn";
    cost = 1;
  } else if (["charges", "recharge"].includes(usageKind)) {
    cost = 1;
  }
  const resource = resources.find((item) => String(item.id) === String(resourceId))
    || resources.find((item) => item.action_id && String(item.action_id) === String(action?.id))
    || null;
  if (!resource || cost <= 0) return { ok: true, tracked: false, resource: null, resource_id: resourceId, cost: 0, label: "" };
  const current = resource.current;
  let ok = true;
  if (resource.kind === "recharge") ok = Boolean(resource.ready) && current !== 0;
  else if (Number.isFinite(Number(current))) ok = Number(current) >= cost;
  return {
    ok,
    tracked: true,
    resource,
    resource_id: resource.id,
    resource_kind: resource.kind,
    cost,
    current,
    max: resource.max,
    label: resource.name,
  };
}

function getMonsterResourceDisplay(state = {}) {
  if (!state.tracked) return "без лимита";
  const resource = state.resource || {};
  if (resource.kind === "recharge") {
    return state.ok
      ? `готово • перезарядка ${resource.recharge_min}${resource.recharge_max !== resource.recharge_min ? `–${resource.recharge_max}` : ""}`
      : `не готово • бросок d6: ${resource.recharge_min}${resource.recharge_max !== resource.recharge_min ? `–${resource.recharge_max}` : ""}`;
  }
  if (resource.kind === "legendary_points") return `${state.current ?? 0}/${state.max ?? 0} очк. • цена ${state.cost}`;
  return `${state.current ?? "?"}/${state.max ?? "?"}${state.cost ? ` • цена ${state.cost}` : ""}`;
}

function getMonsterActionTurnResource(action = {}) {
  const activation = String(action.activation || "action").toLowerCase();
  if (activation === "bonus_action") return "bonus_action";
  if (activation === "reaction") return "reaction";
  if (["legendary_action", "lair_action", "mythic_action", "passive"].includes(activation)) return "none";
  return "action";
}


function readCountWord(value = "") {
  const raw = String(value || "").toLowerCase().replace(/ё/g, "е");
  const words = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    одна: 1, один: 1, одно: 1,
    две: 2, два: 2,
    три: 3,
    четыре: 4,
    пять: 5,
    шесть: 6,
  };
  const digit = raw.match(/\b([1-6])\b/);
  if (digit) return safeNumber(digit[1], 1);
  for (const [word, count] of Object.entries(words)) {
    if (new RegExp(`\\b${word}\\b`, "i").test(raw)) return count;
  }
  return 0;
}

function getEntryAttackSequenceProfile(entry = {}) {
  const source = entry && typeof entry === "object" ? entry : {};
  const monsterProfiles = getEntryMonsterMultiattacks(source);
  const monsterProfile = monsterProfiles[0] || null;
  if (monsterProfile) {
    return {
      count: monsterProfile.count,
      max_count: Math.max(monsterProfile.count, ...monsterProfiles.map((profile) => profile.count)),
      kind: "multiattack",
      label: `${monsterProfile.name} • ${monsterProfile.mode === "fixed" ? "фиксированная последовательность" : "выбор GM"}`,
      detected_from_text: false,
      monster_profile: monsterProfile,
    };
  }
  const totalAttackCandidates = [
    source.attacks_per_action,
    source.attack_count,
    source.multiattack_count,
    source.combat_profile?.attacks_per_action,
    source.combat_profile?.attack_count,
    source.combat_profile?.multiattack_count,
    source.snapshot?.attacks_per_action,
    source.snapshot?.attack_count,
    source.snapshot?.multiattack_count,
    source.bestiary_summary?.multiattack_count,
  ];
  const extraAttackCandidates = [
    source.extra_attack_count,
    source.extra_attacks,
    source.combat_profile?.extra_attack_count,
    source.combat_profile?.extra_attacks,
    source.snapshot?.extra_attack_count,
  ];
  const explicitTotal = totalAttackCandidates.map((value) => safeNumber(value, 0)).find((value) => value > 0) || 0;
  const explicitExtra = extraAttackCandidates.map((value) => safeNumber(value, -1)).find((value) => value >= 0);
  // attacks_per_action — уже итоговое число, extra_attack_count — количество
  // атак сверх первой. Эти поля нельзя смешивать: extra_attack_count=1 означает 2 атаки.
  const explicit = explicitTotal || (explicitExtra !== undefined ? explicitExtra + 1 : 0);

  const featureText = [
    ...safeArray(source.features),
    ...safeArray(source.combat_profile?.features),
    ...safeArray(source.snapshot?.features),
    ...safeArray(source.snapshot?.actions),
    ...safeArray(source.actions),
    ...safeArray(source.bestiary_summary?.actions),
  ].map((item) => displayText(item?.description || item?.text || item?.name || item?.title || item, "")).join(" | ");

  const normalized = featureText.toLowerCase().replace(/ё/g, "е");
  const hasMultiattack = /мультиатак|multiattack|несколько атак|multiple attacks/.test(normalized);
  const hasExtraAttack = /дополнительн(?:ая|ые) атак|extra attack/.test(normalized);
  let inferred = 1;
  let sourceLabel = "Одна атака";

  if (hasMultiattack) {
    const match = normalized.match(/(?:мультиатак\w*|multiattack)[^.!?]{0,180}(?:совершает|делает|makes?)\s+([^\s,.!?:;]+)/i)
      || normalized.match(/(?:совершает|делает|makes?)\s+([^\s,.!?:;]+)\s+(?:атак|attacks?)/i);
    inferred = Math.max(2, readCountWord(match?.[1] || "") || 2);
    sourceLabel = "Мультиатака";
  } else if (hasExtraAttack) {
    inferred = 2;
    const tierMatch = normalized.match(/extra attack\s*\((\d+)\)|дополнительн(?:ая|ые) атак\w*\s*\((\d+)\)/i);
    if (tierMatch) inferred = Math.max(2, safeNumber(tierMatch[1] || tierMatch[2], 1) + 1);
    sourceLabel = "Дополнительная атака";
  }

  // Осторожный fallback для типичных боевых классов 5 уровня. Он нужен только
  // когда LSS не экспортировал feature отдельным объектом. Волшебникам и прочим
  // кастерам дополнительная атака не приписывается.
  const level = Math.max(0, safeNumber(source.level || source.combat_profile?.level, 0));
  const className = displayText(source.class_name || source.class || source.combat_profile?.class_name, "").toLowerCase();
  if (!explicit && !hasMultiattack && !hasExtraAttack && level >= 5 && /(воин|fighter|варвар|barbarian|паладин|paladin|следопыт|ranger|монах|monk)/i.test(className)) {
    inferred = /(воин|fighter)/i.test(className)
      ? level >= 20
        ? 4
        : level >= 11
          ? 3
          : 2
      : 2;
    sourceLabel = "Уровень класса: Extra Attack";
  }

  const count = Math.max(1, Math.min(6, explicit || inferred || 1));
  return {
    count,
    // Нельзя превращать одну обычную атаку в четыре через селектор. Ручное
    // увеличение серии появится позже отдельным и явно помеченным GM override.
    max_count: count,
    kind: hasMultiattack ? "multiattack" : count > 1 ? "extra_attack" : "single",
    label: explicit > 1 ? "Профиль: серия атак" : sourceLabel,
    detected_from_text: Boolean(hasMultiattack || hasExtraAttack),
  };
}

function getAttackById(entry, attackId, fallback = {}) {
  const id = String(attackId || "").trim();
  const attacks = getEntryAttacks(entry);
  return attacks.find((attack) => String(attack.id) === id)
    || attacks.find((attack) => String(attack.name).toLowerCase() === String(fallback.name || "").toLowerCase())
    || fallback;
}

function inferActionResource(value, fallback = "action") {
  const text = displayText(value, "").toLowerCase();
  if (/бонус|bonus/.test(text)) return "bonus_action";
  if (/реакц|reaction/.test(text)) return "reaction";
  if (/свобод|free/.test(text)) return "free_action";
  if (/взаимодейств|предмет|object interaction/.test(text)) return "object_interaction";
  if (/движ|movement/.test(text)) return "movement";
  return fallback;
}


// ------------------------------------------------------------
// MULTICLASS CASTING / RESOURCE CONTRACT
// ------------------------------------------------------------
// Master Room v22 передаёт несколько профилей магии, отдельные пулы обычных
// ячеек и Магии договора, а также классовые ресурсы. Combat не должен снова
// угадывать эти значения из одной общей характеристики.

function normalizeCombatCastingProfile(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const classId = displayText(source.class_id || source.id, `spell-class-${index + 1}`);
  return {
    ...source,
    class_id: classId,
    class_name: displayText(source.class_name || source.label || source.name, classId),
    class_level: Math.max(0, safeNumber(source.class_level ?? source.level, 0)),
    subclass_id: displayText(source.subclass_id, ""),
    subclass_name: displayText(source.subclass_name || source.subclass, ""),
    caster_kind: displayText(source.caster_kind || source.type, "none"),
    ability: normalizeAbilityKey(source.ability || source.spellcasting_ability || "", "int"),
    modifier: safeNumber(source.modifier, 0),
    attack_bonus: safeNumber(source.attack_bonus ?? source.spell_attack ?? source.attack, 0),
    save_dc: Math.max(0, safeNumber(source.save_dc ?? source.spell_save_dc ?? source.dc, 0)),
    max_spell_level: Math.max(0, safeNumber(source.max_spell_level, 0)),
    is_starting_class: Boolean(source.is_starting_class),
  };
}

function getEntrySpellcastingProfiles(entry = {}) {
  const raw = safeArray(entry?.spellcasting_profiles || entry?.spellcasting?.classes);
  const rows = raw.map(normalizeCombatCastingProfile).filter((row) => row.class_id || row.class_name);
  if (rows.length) return rows;

  const legacy = entry?.spellcasting && typeof entry.spellcasting === "object" ? entry.spellcasting : {};
  if (!Object.keys(legacy).length) return [];
  return [normalizeCombatCastingProfile({
    class_id: legacy.primary_class_id || entry?.class_id || "primary",
    class_name: entry?.class_name || "Основной класс",
    class_level: entry?.level || 0,
    ability: legacy.ability || "int",
    attack_bonus: legacy.attack_bonus ?? legacy.spell_attack ?? legacy.attack,
    save_dc: legacy.save_dc ?? legacy.spell_save_dc ?? legacy.dc,
    is_starting_class: true,
    type: legacy.type || "legacy",
  }, 0)];
}

function resolveSpellcastingProfile(entry = {}, item = {}) {
  const profiles = getEntrySpellcastingProfiles(entry);
  if (!profiles.length) return null;
  const requestedId = displayText(
    item.source_class_id || item.class_id || item.spellcasting_class_id || item.casting_class_id || item.class_source_id,
    "",
  ).toLowerCase();
  const requestedName = displayText(
    item.source_class_name || item.class_name || item.spellcasting_class_name || item.casting_class_name || item.class_source,
    "",
  ).toLowerCase();

  return profiles.find((profile) => requestedId && String(profile.class_id).toLowerCase() === requestedId)
    || profiles.find((profile) => requestedName && String(profile.class_name).toLowerCase() === requestedName)
    || profiles.find((profile) => profile.is_starting_class)
    || profiles[0];
}

function normalizeCombatSlotRecord(raw = {}, pool = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const level = Math.max(1, safeNumber(source.level ?? source.circle ?? source.spell_level ?? pool.slot_level, 1));
  const total = Math.max(0, safeNumber(source.total ?? source.max ?? source.value ?? pool.total, 0));
  let used = source.used ?? source.spent ?? source.filled ?? pool.used;
  if ((used === undefined || used === null || used === "") && (source.remaining !== undefined || pool.remaining !== undefined)) {
    used = Math.max(0, total - safeNumber(source.remaining ?? pool.remaining, total));
  }
  used = Math.max(0, Math.min(total || Number.MAX_SAFE_INTEGER, safeNumber(used, 0)));
  return {
    ...source,
    level,
    total,
    used,
    remaining: Math.max(0, total - used),
    pool_id: displayText(source.pool_id || pool.pool_id, "standard-spell-slots"),
    pool_type: displayText(source.pool_type || pool.pool_type, "standard"),
  };
}

function getEntrySpellSlotPools(entry = {}) {
  const rows = safeArray(entry?.spell_slot_pools || entry?.spellcasting?.pools).map((raw, index) => {
    const source = raw && typeof raw === "object" ? raw : {};
    const poolType = displayText(source.pool_type || source.type, index === 0 ? "standard" : "custom");
    const poolId = displayText(source.pool_id || source.id, `${poolType}-spell-slots`);
    return {
      ...source,
      pool_id: poolId,
      pool_type: poolType,
      label: displayText(source.label || source.name, poolType === "pact" ? "Магия договора" : "Ячейки заклинаний"),
      class_id: displayText(source.class_id, ""),
      class_name: displayText(source.class_name, ""),
      restore: displayText(source.restore, poolType === "pact" ? "short_rest" : "long_rest"),
      slots: safeArray(source.slots).map((slot) => normalizeCombatSlotRecord(slot, { ...source, pool_id: poolId, pool_type: poolType })),
    };
  }).filter((pool) => pool.slots.length);

  const hasStandard = rows.some((pool) => pool.pool_type === "standard");
  const hasPact = rows.some((pool) => pool.pool_type === "pact");

  if (!hasStandard && safeArray(entry?.spell_slots).length) {
    const standardSlots = safeArray(entry.spell_slots)
      .filter((slot) => !slot?.pact && displayText(slot?.pool_type, "standard") !== "pact")
      .map((slot) => normalizeCombatSlotRecord(slot, { pool_id: "standard-spell-slots", pool_type: "standard" }));
    if (standardSlots.length) {
      rows.unshift({
        pool_id: "standard-spell-slots",
        pool_type: "standard",
        label: getEntrySpellcastingProfiles(entry).length > 1 ? "Общие ячейки мультикласса" : "Ячейки заклинаний",
        restore: "long_rest",
        slots: standardSlots,
      });
    }
  }

  const pact = entry?.pact_magic && typeof entry.pact_magic === "object"
    ? entry.pact_magic
    : entry?.spellcasting?.pact_magic && typeof entry.spellcasting.pact_magic === "object"
      ? entry.spellcasting.pact_magic
      : null;
  if (!hasPact && pact && safeNumber(pact.total, 0) > 0) {
    const poolId = displayText(pact.pool_id, "pact-magic");
    rows.push({
      pool_id: poolId,
      pool_type: "pact",
      label: "Магия договора",
      class_id: displayText(pact.class_id, "warlock"),
      class_name: displayText(pact.class_name, "Колдун"),
      restore: "short_rest",
      slots: [normalizeCombatSlotRecord({
        level: pact.slot_level ?? pact.level,
        total: pact.total,
        used: pact.used,
        remaining: pact.remaining,
      }, { pool_id: poolId, pool_type: "pact", total: pact.total, used: pact.used, remaining: pact.remaining, slot_level: pact.slot_level ?? pact.level })],
    });
  }

  return rows;
}

function getSpellCastSlotOptions(entry = {}) {
  const pools = getEntrySpellSlotPools(entry);
  return pools.flatMap((pool) => safeArray(pool.slots).map((slot) => ({
    ...slot,
    pool_id: pool.pool_id,
    pool_type: pool.pool_type,
    pool_label: pool.label,
    pool_class_id: pool.class_id || "",
    pool_class_name: pool.class_name || "",
    restore: pool.restore || "",
    tracked: true,
  }))).sort((a, b) => a.level - b.level || (a.pool_type === "standard" ? -1 : 1));
}

function getBestSpellSlotState(entry = {}, level = 0) {
  const normalizedLevel = Math.max(0, safeNumber(level, 0));
  if (normalizedLevel === 0) return { level: 0, total: 0, used: 0, remaining: null, tracked: true, cantrip: true };
  const options = getSpellCastSlotOptions(entry).filter((slot) => slot.level >= normalizedLevel);
  if (!options.length) {
    const hasPools = getEntrySpellSlotPools(entry).length > 0;
    return hasPools
      ? { level: normalizedLevel, total: 0, used: 0, remaining: 0, tracked: true }
      : { level: normalizedLevel, total: null, used: null, remaining: null, tracked: false, untracked: true };
  }
  return options.find((slot) => slot.remaining > 0) || options[0];
}

function normalizeCombatClassResource(raw = {}, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const totalNumber = Number(source.total);
  const currentNumber = Number(source.current);
  const total = Number.isFinite(totalNumber) ? Math.max(0, totalNumber) : null;
  const current = total === null
    ? null
    : Math.max(0, Math.min(total, Number.isFinite(currentNumber) ? currentNumber : total));
  return {
    ...source,
    id: displayText(source.id || source.pool_id, `class-resource-${index + 1}`),
    key: displayText(source.key, `resource-${index + 1}`),
    label: displayText(source.label || source.name, `Ресурс ${index + 1}`),
    source_class_id: displayText(source.source_class_id || source.class_id, ""),
    source_class_name: displayText(source.source_class_name || source.class_name, ""),
    total,
    current,
    used: total === null ? null : Math.max(0, total - current),
    formula: displayText(source.formula, ""),
    restore: displayText(source.restore, ""),
    activation: displayText(source.activation, ""),
    once_per: displayText(source.once_per, ""),
    pool_id: displayText(source.pool_id || source.shared_pool || source.id, ""),
  };
}

function getEntryClassResources(entry = {}) {
  return safeArray(entry?.class_resources || entry?.combat_profile?.resources).map(normalizeCombatClassResource);
}

function resolveFeatureClassResource(entry = {}, item = {}, name = "", description = "") {
  const resources = getEntryClassResources(entry);
  if (!resources.length) return null;
  const explicitId = displayText(item.class_resource_id || item.resource_id || item.pool_id, "").toLowerCase();
  const explicitKey = displayText(item.class_resource_key || item.resource_key || item.key, "").toLowerCase();
  if (explicitId) {
    const exact = resources.find((resource) => [resource.id, resource.pool_id].some((value) => String(value || "").toLowerCase() === explicitId));
    if (exact) return exact;
  }
  if (explicitKey) {
    const exact = resources.find((resource) => String(resource.key || "").toLowerCase() === explicitKey);
    if (exact) return exact;
  }

  const haystack = `${name} ${description}`.toLowerCase().replace(/ё/g, "е");
  return resources.find((resource) => {
    const label = String(resource.label || "").toLowerCase().replace(/ё/g, "е");
    const key = String(resource.key || "").toLowerCase().replace(/[_-]+/g, " ");
    return (label.length >= 4 && haystack.includes(label)) || (key.length >= 4 && haystack.includes(key));
  }) || null;
}

function getSpellSlotState(entry, level = 0) {
  const normalizedLevel = Math.max(0, safeNumber(level, 0));
  if (normalizedLevel === 0) {
    return { level: 0, total: 0, used: 0, remaining: null, tracked: true, cantrip: true };
  }

  const slots = safeArray(entry?.spell_slots);
  // Монстры и врождённые заклинатели иногда приходят без таблицы ячеек. Это не
  // «бесконечные ячейки»: ресурс честно помечается как неотслеживаемый. Если
  // таблица есть, отсутствие нужного круга означает ноль доступных ячеек.
  if (!slots.length) {
    return { level: normalizedLevel, total: null, used: null, remaining: null, tracked: false, untracked: true };
  }

  const slot = slots.find((item) => safeNumber(item?.level ?? item?.circle ?? item?.spell_level, -1) === normalizedLevel);
  if (!slot) return { level: normalizedLevel, total: 0, used: 0, remaining: 0, tracked: true };
  const total = Math.max(0, safeNumber(slot.total ?? slot.max ?? slot.value, 0));
  const used = Math.max(0, safeNumber(slot.used ?? slot.filled ?? slot.spent, 0));
  return { level: normalizedLevel, total, used, remaining: Math.max(0, total - used), tracked: true };
}

function parseDiceFormula(value = "") {
  const text = String(value || "").trim().toLowerCase().replace(/\s+/g, "");
  const match = text.match(/^(\d*)d(\d+)(?:([+−-])(\d+))?$/);
  if (!match) return null;
  return {
    count: Math.max(1, safeNumber(match[1] || 1, 1)),
    sides: Math.max(2, safeNumber(match[2], 6)),
    modifier: match[3] ? (match[3] === "-" || match[3] === "−" ? -1 : 1) * safeNumber(match[4], 0) : 0,
  };
}

function formatDiceFormula(parts = {}) {
  const count = Math.max(1, safeNumber(parts.count, 1));
  const sides = Math.max(2, safeNumber(parts.sides, 6));
  const modifier = safeNumber(parts.modifier, 0);
  return `${count}d${sides}${modifier ? `${modifier > 0 ? "+" : ""}${modifier}` : ""}`;
}

function parseUpcastRule(item = {}, description = "") {
  const direct = displayText(item.upcast_dice || item.damage_per_slot_level || item.higher_level_damage || item.at_higher_levels || item.scaling, "");
  const combined = `${direct} ${description}`.replace(/ё/g, "е");
  const diceMatch = combined.match(/(?:увелич(?:ивается|ить)|добав(?:ляется|ить)|additional|extra)[^\d]{0,28}(\d+d\d+)(?:[^\d]{0,24}(?:за каждый|per each|per slot|за круг|уровень ячейки))?/i)
    || direct.match(/(\d+d\d+)/i);
  const targetMatch = combined.match(/(?:дополнительн\w*|additional)[^\d]{0,18}(\d+)\s*(?:цел|target)/i);
  const areaMatch = combined.match(/(?:радиус|област|area|radius)[^\d]{0,18}(\d+)\s*(?:фт|фут|feet)/i);
  const flatMatch = combined.match(/(?:увелич(?:ивается|ить)|добав(?:ляется|ить)|additional|extra)[^\d]{0,18}(\d+)\s*(?:урона|damage)/i);
  return {
    dice: diceMatch ? diceMatch[1].replace(/\s+/g, "") : "",
    flat: flatMatch ? safeNumber(flatMatch[1], 0) : 0,
    targets: targetMatch ? safeNumber(targetMatch[1], 0) : 0,
    area: areaMatch ? safeNumber(areaMatch[1], 0) : 0,
  };
}

function applySpellUpcast(baseFormula = "", baseLevel = 0, castLevel = 0, rule = {}) {
  const levels = Math.max(0, safeNumber(castLevel, baseLevel) - Math.max(0, safeNumber(baseLevel, 0)));
  const base = parseDiceFormula(baseFormula);
  const extra = parseDiceFormula(rule.dice || "");
  if (!levels || !base) return { formula: baseFormula, levels, flatBonus: 0 };
  let count = base.count;
  let modifier = base.modifier;
  if (extra && extra.sides === base.sides) count += extra.count * levels;
  modifier += Math.max(0, safeNumber(rule.flat, 0)) * levels;
  return { formula: formatDiceFormula({ count, sides: base.sides, modifier }), levels, flatBonus: Math.max(0, safeNumber(rule.flat, 0)) * levels };
}

function getAvailableSpellSlots(entry, minimumLevel = 1) {
  return safeArray(entry?.spell_slots)
    .map((item) => getSpellSlotState(entry, safeNumber(item?.level ?? item?.circle ?? item?.spell_level, 0)))
    .filter((slot) => slot.level >= Math.max(1, safeNumber(minimumLevel, 1)) && slot.tracked && slot.total > 0)
    .sort((a, b) => a.level - b.level);
}

function renderSpellcastingProfileSelect(entry, spell = {}) {
  const profiles = getEntrySpellcastingProfiles(entry);
  if (!profiles.length) {
    return `<label><span>Источник магии</span><select data-combat-roll-field="spellcasting_profile_id"><option value="">Общий профиль</option></select></label>`;
  }
  const requested = displayText(spell.source_class_id || spell.spellcasting_profile_id, "");
  const selected = profiles.find((profile) => requested && profile.class_id === requested)
    || profiles.find((profile) => profile.is_starting_class)
    || profiles[0];
  return `
    <label>
      <span>Источник магии</span>
      <select data-combat-roll-field="spellcasting_profile_id">
        ${profiles.map((profile) => `<option
          value="${escapeHtml(profile.class_id)}"
          data-casting-class-id="${escapeHtml(profile.class_id)}"
          data-casting-class-name="${escapeHtml(profile.class_name)}"
          data-casting-ability="${escapeHtml(profile.ability)}"
          data-casting-attack-bonus="${escapeHtml(String(profile.attack_bonus))}"
          data-casting-save-dc="${escapeHtml(String(profile.save_dc))}"
          ${profile.class_id === selected.class_id ? "selected" : ""}
        >${escapeHtml(profile.class_name)}${profile.subclass_name ? ` • ${escapeHtml(profile.subclass_name)}` : ""} • ${escapeHtml(profile.ability.toUpperCase())} • атака ${escapeHtml(formatSignedValue(profile.attack_bonus))} • Сл ${escapeHtml(String(profile.save_dc))}</option>`).join("")}
      </select>
    </label>
  `;
}

function renderSpellCastLevelSelect(entry, spell = {}) {
  const baseLevel = Math.max(0, safeNumber(spell.level, 0));
  const options = getSpellCastSlotOptions(entry);
  const hasTrackedPools = getEntrySpellSlotPools(entry).length > 0;
  const rows = options.length
    ? options
    : Array.from({ length: 9 }, (_, index) => ({
        level: index + 1,
        total: null,
        used: null,
        remaining: null,
        tracked: false,
        pool_id: "untracked-spell-slots",
        pool_type: "untracked",
        pool_label: "Ячейки не отслеживаются",
      }));

  let selectedIndex = rows.findIndex((slot) => slot.level === baseLevel && (slot.remaining === null || slot.remaining > 0));
  if (selectedIndex < 0) selectedIndex = rows.findIndex((slot) => slot.level >= Math.max(1, baseLevel) && (slot.remaining === null || slot.remaining > 0));
  if (selectedIndex < 0) selectedIndex = rows.findIndex((slot) => slot.level >= Math.max(1, baseLevel));

  return `
    <label data-combat-spell-cast-level-control>
      <span>Ячейка каста</span>
      <select data-combat-roll-field="spell_cast_level">
        <option value="0" data-slot-tracked="1" data-slot-remaining="" data-slot-total="0" data-slot-pool-id="cantrip" data-slot-pool-type="cantrip" data-slot-pool-label="Без ячейки" ${baseLevel === 0 ? "selected" : ""}>Заговор • без ячейки</option>
        ${rows.map((slot, index) => {
          const tracked = slot.tracked === false || !hasTrackedPools ? "0" : "1";
          const remaining = slot.remaining === null || slot.remaining === undefined ? "" : Math.max(0, safeNumber(slot.remaining, 0));
          const total = slot.total === null || slot.total === undefined ? "" : Math.max(0, safeNumber(slot.total, 0));
          const restore = slot.restore === "short_rest" ? " • короткий отдых" : "";
          const label = tracked === "1"
            ? `${slot.pool_label} • ${slot.level} круг • осталось ${remaining}/${total}${restore}`
            : `${slot.pool_label} • ${slot.level} круг`;
          return `<option value="${slot.level}"
            data-slot-tracked="${tracked}"
            data-slot-remaining="${escapeHtml(String(remaining))}"
            data-slot-total="${escapeHtml(String(total))}"
            data-slot-used="${escapeHtml(String(slot.used ?? ""))}"
            data-slot-pool-id="${escapeHtml(slot.pool_id || "")}"
            data-slot-pool-type="${escapeHtml(slot.pool_type || "")}"
            data-slot-pool-label="${escapeHtml(slot.pool_label || "")}"
            data-slot-source-class-id="${escapeHtml(slot.pool_class_id || "")}"
            ${baseLevel > 0 && index === selectedIndex ? "selected" : ""}
          >${escapeHtml(label)}</option>`;
        }).join("")}
      </select>
    </label>
  `;
}

function normalizeAbilityKey(value, fallback = "dex") {
  const raw = displayText(value, "").toLowerCase().replace(/ё/g, "е");
  const aliases = [
    ["str", /^(?:str|strength|сила|сил)$/i],
    ["dex", /^(?:dex|dexterity|ловкость|ловк|лвк)$/i],
    ["con", /^(?:con|constitution|телосложение|телосл|вын)$/i],
    ["int", /^(?:int|intelligence|интеллект|инт)$/i],
    ["wis", /^(?:wis|wisdom|мудрость|мдр)$/i],
    ["cha", /^(?:cha|charisma|харизма|хар)$/i],
  ];
  const found = aliases.find(([, pattern]) => pattern.test(raw.trim()));
  if (found) return found[0];
  const embedded = aliases.find(([, pattern]) => pattern.test(raw.replace(/[^a-zа-я]/gi, "")));
  return embedded?.[0] || fallback;
}

function getAbilityLabel(key) {
  return ABILITY_OPTIONS.find(([ability]) => ability === normalizeAbilityKey(key, key))?.[1] || String(key || "характеристика").toUpperCase();
}

function getNumericSaveValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const match = value.replace("−", "-").match(/[+-]?\d+/);
    return match ? safeNumber(match[0], 0) : null;
  }
  if (!value || typeof value !== "object") return null;
  const direct = value.total ?? value.modifier ?? value.mod ?? value.bonus ?? value.value ?? value.check;
  if (direct !== undefined && direct !== null && direct !== "") return safeNumber(direct, 0);
  return null;
}

function getEntrySaveModifier(entry, abilityValue = "dex") {
  const ability = normalizeAbilityKey(abilityValue, "dex");
  const saveSources = [entry?.saves, entry?.combat_profile?.saves, entry?.snapshot?.saves, entry?.sheet?.saves];
  for (const source of saveSources) {
    if (!source || typeof source !== "object") continue;
    const record = source[ability] ?? source[{ str: "strength", dex: "dexterity", con: "constitution", int: "intelligence", wis: "wisdom", cha: "charisma" }[ability]];
    const explicit = getNumericSaveValue(record);
    if (explicit !== null) return explicit;
    if (record && typeof record === "object" && readBool(record.isProf ?? record.proficient ?? record.is_proficient, false)) {
      const score = safeNumber(entry?.abilities?.[ability], 10);
      return Math.floor((score - 10) / 2) + Math.max(0, safeNumber(entry?.proficiency_bonus, 0));
    }
  }
  const score = safeNumber(entry?.abilities?.[ability], 10);
  return Math.floor((score - 10) / 2);
}

function normalizeSaveSuccessResult(value, text = "") {
  const raw = displayText(value, "").toLowerCase();
  const combined = `${raw} ${displayText(text, "").toLowerCase()}`;
  if (/half|половин|половину|half damage|half as much/.test(combined)) return "half";
  if (/full|полный урон|same damage/.test(combined)) return "full";
  if (/none|no damage|без урона|не получает урон|никакого урона/.test(combined)) return "none";
  return "none";
}

function normalizeDamageTrait(value) {
  return displayText(value, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/электричеств|lightning/g, "молния")
    .replace(/thunder/g, "гром")
    .replace(/fire/g, "огонь")
    .replace(/cold/g, "холод")
    .replace(/acid/g, "кислота")
    .replace(/poison/g, "яд")
    .replace(/necrotic/g, "некротический")
    .replace(/radiant/g, "излучение")
    .replace(/psychic/g, "психический")
    .replace(/force/g, "силовой")
    .replace(/slashing/g, "рубящий")
    .replace(/piercing/g, "колющий")
    .replace(/bludgeoning/g, "дробящий")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .trim();
}

function parseTraitList(value) {
  if (Array.isArray(value)) return value.map((item) => normalizeDamageTrait(item?.name || item?.label || item)).filter(Boolean);
  if (value && typeof value === "object") return Object.entries(value).filter(([, enabled]) => Boolean(enabled)).map(([key]) => normalizeDamageTrait(key)).filter(Boolean);
  return displayText(value, "").split(/[,;/|]+/).map(normalizeDamageTrait).filter(Boolean);
}

function traitMatchesDamage(list, damageType) {
  const key = normalizeDamageTrait(damageType);
  if (!key) return false;
  return parseTraitList(list).some((item) => item === key || item.includes(key) || key.includes(item));
}

function applyDamageTraits(amountValue, damageType, traits = {}) {
  const original = Math.max(0, safeNumber(amountValue, 0));
  if (!original || !normalizeDamageTrait(damageType)) return { original, total: original, multiplier: 1, reason: "" };
  const immune = traitMatchesDamage(traits.immunities, damageType);
  const resistant = traitMatchesDamage(traits.resistances, damageType);
  const vulnerable = traitMatchesDamage(traits.vulnerabilities, damageType);
  if (immune) return { original, total: 0, multiplier: 0, reason: "иммунитет" };
  if (resistant && vulnerable) return { original, total: original, multiplier: 1, reason: "сопротивление и уязвимость взаимно отменились" };
  if (resistant) return { original, total: Math.floor(original / 2), multiplier: 0.5, reason: "сопротивление" };
  if (vulnerable) return { original, total: original * 2, multiplier: 2, reason: "уязвимость" };
  return { original, total: original, multiplier: 1, reason: "" };
}

function getEntryDamageTraits(entry = {}) {
  return {
    resistances: safeArray(entry.resistances || entry.combat_profile?.resistances || entry.snapshot?.resistances),
    immunities: safeArray(entry.immunities || entry.combat_profile?.immunities || entry.snapshot?.immunities),
    vulnerabilities: safeArray(entry.vulnerabilities || entry.combat_profile?.vulnerabilities || entry.snapshot?.vulnerabilities),
  };
}

function renderEntryMechanicalOptionData(entry = {}) {
  const traits = getEntryDamageTraits(entry);
  return [
    ["save-str", getEntrySaveModifier(entry, "str")],
    ["save-dex", getEntrySaveModifier(entry, "dex")],
    ["save-con", getEntrySaveModifier(entry, "con")],
    ["save-int", getEntrySaveModifier(entry, "int")],
    ["save-wis", getEntrySaveModifier(entry, "wis")],
    ["save-cha", getEntrySaveModifier(entry, "cha")],
    ["resistances", JSON.stringify(traits.resistances)],
    ["immunities", JSON.stringify(traits.immunities)],
    ["vulnerabilities", JSON.stringify(traits.vulnerabilities)],
    ["concentrating", entry?.concentration ? "1" : "0"],
  ].map(([key, value]) => `data-${key}="${escapeHtml(String(value))}"`).join(" ");
}

function isOpaqueSpellIdentifier(value) {
  const raw = String(value || "").trim();
  return /^[a-f0-9]{20,}$/i.test(raw) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(raw);
}


function normalizeSpellAreaShape(value, text = "") {
  const raw = `${displayText(value, "")} ${displayText(text, "")}`.toLowerCase().replace(/ё/g, "е");
  if (/конус|cone/.test(raw)) return "cone";
  if (/линия|line/.test(raw)) return "line";
  if (/куб|cube/.test(raw)) return "cube";
  if (/сфера|радиус|radius|sphere|круг|circle|цилиндр|cylinder/.test(raw)) return "radius";
  return "single";
}

function inferSpellAreaSize(value, text = "") {
  const explicit = safeNumber(value, 0);
  if (explicit > 0) return explicit;
  const raw = `${displayText(text, "")}`.replace(/ё/g, "е");
  const patterns = [
    /(?:радиус(?:ом)?|radius)\s*(\d+)\s*(?:фт|фут|feet|foot)?/i,
    /(\d+)\s*(?:-?футов(?:ый|ая|ое)?|-?foot|-?feet)\s*(?:радиус|radius|сфера|sphere|конус|cone|линия|line|куб|cube)/i,
    /(?:сфера|sphere|конус|cone|линия|line|куб|cube)[^\d]{0,18}(\d+)\s*(?:фт|фут|feet|foot)/i,
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (match) return Math.max(0, safeNumber(match[1], 0));
  }
  return 0;
}

function normalizeSpellTargeting(item = {}, description = "") {
  const raw = `${displayText(item.target_type || item.targeting || item.targets || item.area, "")} ${description}`.toLowerCase();
  const shape = normalizeSpellAreaShape(item.area_shape || item.shape || item.area, raw);
  const areaSize = inferSpellAreaSize(item.area_size || item.radius || item.size_ft || item.area_feet, raw);
  const maxTargets = Math.max(1, safeNumber(item.max_targets || item.target_count || item.targets_count, shape === "single" ? 1 : 99));
  const affects = /союз|ally|friendly/.test(raw) && !/враг|enemy|hostile/.test(raw)
    ? "allies"
    : /враг|enemy|hostile/.test(raw) && !/союз|ally|friendly/.test(raw)
      ? "enemies"
      : "any";
  return {
    shape,
    area_size: areaSize,
    max_targets: maxTargets,
    affects,
    is_area: shape !== "single" || maxTargets > 1,
  };
}

function getEntryTeam(entry = {}) {
  const disposition = String(entry.disposition || entry.attitude || "").trim().toLowerCase();
  if (["ally", "friendly", "friend", "союзник", "дружественный"].includes(disposition)) return "ally";
  if (["enemy", "hostile", "враг", "враждебный"].includes(disposition)) return "enemy";
  if (["neutral", "нейтральный"].includes(disposition)) return "neutral";

  const entryType = String(entry.entry_type || entry.type || "").toLowerCase();
  const kind = String(entry.entity_kind || entry.kind || "").toLowerCase();
  if (entryType === "enemy" || ["enemy", "monster", "hostile"].includes(kind)) return "enemy";
  // NPC сам по себе не обязан быть врагом: явная сторона важнее типа существа.
  if (entryType === "npc" || kind === "npc") return "neutral";
  return "ally";
}

function renderSpellMultiTargetSelector(entries = [], current = null, target = null, spell = {}) {
  const currentId = String(current?.entry_id || "");
  const targetId = String(target?.entry_id || "");
  const living = safeArray(entries).filter((entry) => entry && String(entry.entry_id || "") !== currentId && !isDeadEnemy(entry));
  if (!living.length) return `<div class="combat-ref-target-picker-empty">Нет доступных целей.</div>`;
  return `
    <div class="combat-ref-spell-targeting" data-combat-spell-targeting>
      <div class="combat-ref-spell-targeting-head">
        <div><strong>Цели и область</strong><small>Выбери одну или несколько целей. Ресурс и ячейка тратятся один раз.</small></div>
        <div class="combat-ref-target-tools">
          <button type="button" data-combat-action="multi-target-team" data-combat-target-team="enemy">Враги</button>
          <button type="button" data-combat-action="multi-target-team" data-combat-target-team="ally">Союзники</button>
          <button type="button" data-combat-action="multi-target-clear">Сбросить</button>
        </div>
      </div>
      <div class="combat-ref-roll-inline combat-ref-area-controls">
        <label><span>Форма</span><select data-combat-roll-field="spell_area_shape">
          <option value="single" ${spell.area_shape === "single" ? "selected" : ""}>одна цель</option>
          <option value="radius" ${spell.area_shape === "radius" ? "selected" : ""}>радиус / сфера</option>
          <option value="cone" ${spell.area_shape === "cone" ? "selected" : ""}>конус</option>
          <option value="line" ${spell.area_shape === "line" ? "selected" : ""}>линия</option>
          <option value="cube" ${spell.area_shape === "cube" ? "selected" : ""}>куб</option>
        </select></label>
        <label><span>Размер, фт.</span><input type="number" min="0" step="5" value="${escapeHtml(String(spell.area_size || 0))}" data-combat-roll-field="spell_area_size"></label>
        <label><span>Макс. целей</span><input type="number" min="1" max="99" value="${escapeHtml(String(spell.max_targets || 1))}" data-combat-roll-field="spell_max_targets"></label>
      </div>
      <div class="combat-ref-multi-target-list" data-combat-multi-target-list>
        ${living.map((entry) => {
          const checked = String(entry.entry_id) === targetId;
          const traits = getEntryDamageTraits(entry);
          return `<label class="combat-ref-multi-target ${checked ? "is-selected" : ""}" data-combat-multi-target-row data-target-team="${escapeHtml(getEntryTeam(entry))}">
            <input type="checkbox" value="${escapeHtml(entry.entry_id)}" data-combat-multi-target-checkbox ${checked ? "checked" : ""}
              data-target-name="${escapeHtml(entry.name || "Цель")}" data-target-ac="${escapeHtml(String(entry.ac || 0))}"
              data-target-save-str="${escapeHtml(String(getEntrySaveModifier(entry, "str")))}" data-target-save-dex="${escapeHtml(String(getEntrySaveModifier(entry, "dex")))}"
              data-target-save-con="${escapeHtml(String(getEntrySaveModifier(entry, "con")))}" data-target-save-int="${escapeHtml(String(getEntrySaveModifier(entry, "int")))}"
              data-target-save-wis="${escapeHtml(String(getEntrySaveModifier(entry, "wis")))}" data-target-save-cha="${escapeHtml(String(getEntrySaveModifier(entry, "cha")))}"
              data-target-resistances="${escapeHtml(JSON.stringify(traits.resistances))}" data-target-immunities="${escapeHtml(JSON.stringify(traits.immunities))}"
              data-target-vulnerabilities="${escapeHtml(JSON.stringify(traits.vulnerabilities))}" data-target-concentrating="${entry.concentration ? "1" : "0"}">
            <span>${renderPortrait(entry, "combat-ref-multi-target-avatar")}</span>
            <strong>${escapeHtml(entry.name || "Цель")}</strong>
            <small>КД ${escapeHtml(String(entry.ac || 0))} • ${escapeHtml(String(entry.hp_current || 0))}/${escapeHtml(String(entry.hp_max || 0))} HP</small>
          </label>`;
        }).join("")}
      </div>
      <div class="combat-ref-target-count" data-combat-target-count>Выбрано: ${targetId ? 1 : 0}</div>
    </div>`;
}

function normalizeSpellOption(raw, index = 0, entry = null) {
  const item = raw && typeof raw === "object" ? raw : { name: raw };
  const description = displayText(item.description || item.text || item.desc || item.effect, "");
  const resolvedName = displayText(item.name || item.title || item.ru_name || item.label || item.resolved_name || item.catalog_name, "");
  const name = isOpaqueSpellIdentifier(resolvedName) ? "" : (resolvedName || `Заклинание ${index + 1}`);
  const level = Math.max(0, safeNumber(item.level ?? item.circle ?? item.spell_level, 0));
  const activation = displayText(item.action_type || item.activation || item.casting_time || item.time || item.cast_time, "Действие");
  const resource = inferActionResource(activation, "action");
  const damageText = displayText(item.damage || item.damage_dice || item.dice || item.effect, "");
  const parsed = parseAttackFromText(`${name}: ${damageText} ${description}`, name);
  const saveText = displayText(item.save || item.saving_throw || item.save_ability, "");
  const explicitMode = displayText(item.mode || item.spell_mode, "").toLowerCase();
  const mode = explicitMode || (Boolean(item.attack || item.spell_attack || item.requires_attack_roll) ? "attack" : saveText ? "save" : "effect");
  const spellcasting = entry?.spellcasting && typeof entry.spellcasting === "object" ? entry.spellcasting : {};
  const castingProfile = resolveSpellcastingProfile(entry, item);
  const attackBonus = safeNumber(
    item.attack_bonus ?? item.spell_attack_bonus ?? castingProfile?.attack_bonus
      ?? spellcasting.attack_bonus ?? spellcasting.spell_attack ?? spellcasting.attack,
    0,
  );
  const saveDc = Math.max(0, safeNumber(
    item.save_dc ?? item.dc ?? castingProfile?.save_dc
      ?? spellcasting.save_dc ?? spellcasting.spell_save_dc ?? spellcasting.dc,
    0,
  ));
  const slot = getBestSpellSlotState(entry, level);
  const preparedRaw = item.prepared ?? item.is_prepared ?? item.prepared_spell;
  const alwaysPrepared = readBool(item.always_prepared ?? item.alwaysPrepared ?? item.innate ?? item.granted, false);
  const prepared = level === 0 || alwaysPrepared || (preparedRaw === undefined ? true : readBool(preparedRaw, false));
  const targeting = normalizeSpellTargeting(item, `${description} ${damageText}`);
  const upcast = parseUpcastRule(item, `${description} ${damageText}`);
  return {
    id: displayText(item.id || item.spell_id || item.slug || item.key, `spell-${index}`),
    name: clampText(name, 72),
    level,
    school: displayText(item.school, ""),
    activation,
    resource,
    mode: ["attack", "save", "effect"].includes(mode) ? mode : "effect",
    range: displayText(item.range || item.distance, ""),
    duration: displayText(item.duration, ""),
    concentration: readBool(item.concentration, false),
    ritual: readBool(item.ritual, false),
    prepared,
    always_prepared: alwaysPrepared,
    damage_dice: displayText(item.damage_dice || item.damage || parsed.damage_dice, "").replace(/\s+/g, ""),
    damage_type: displayText(item.damage_type || parsed.damage_type, ""),
    effect: clampText(description || damageText, 220),
    save_ability: normalizeAbilityKey(saveText || item.save_stat || item.ability, "dex"),
    save_success: normalizeSaveSuccessResult(item.save_success || item.on_save || item.success_result || (item.half_on_save ? "half" : ""), `${description} ${damageText}`),
    attack_bonus: attackBonus,
    save_dc: saveDc,
    source_class_id: displayText(
      item.source_class_id || item.class_id || item.spellcasting_class_id || castingProfile?.class_id,
      "",
    ),
    source_class_name: displayText(
      item.source_class_name || item.class_name || item.spellcasting_class_name || castingProfile?.class_name,
      "",
    ),
    spellcasting_ability: displayText(item.spellcasting_ability || castingProfile?.ability, ""),
    spellcasting_profile_id: displayText(castingProfile?.class_id, ""),
    source_kind: displayText(item.source_kind || item.source, entry?.source_kind || "lss"),
    area_shape: targeting.shape,
    area_size: targeting.area_size,
    max_targets: targeting.max_targets,
    affects: targeting.affects,
    is_area: targeting.is_area,
    upcast_dice: upcast.dice,
    upcast_flat: upcast.flat,
    upcast_targets: upcast.targets,
    upcast_area: upcast.area,
    slot,
  };
}

function getEntrySpells(entry) {
  const source = entry && typeof entry === "object" ? entry : {};
  const raw = [
    ...safeArray(source.spells),
    ...safeArray(source.combat_profile?.spells),
    ...safeArray(source.combat_profile?.spellbook),
    ...safeArray(source.sheet?.spellsList),
    ...safeArray(source.sheet?.spellCards),
    ...safeArray(source.snapshot?.spells),
  ];
  const seen = new Set();
  return raw.map((item, index) => normalizeSpellOption(item, index, source)).filter((spell) => {
    const key = `${spell.id}|${spell.name}|${spell.level}`.toLowerCase();
    // Явно неподготовленное уровневое заклинание не попадает в боевую панель.
    // Заговоры и always prepared остаются доступными.
    if (!spell.prepared || !spell.name || isOpaqueSpellIdentifier(spell.name) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.level - b.level || a.name.localeCompare(b.name, "ru"));
}

function normalizeFeatureOption(raw, index = 0, entry = null) {
  const item = raw && typeof raw === "object" ? raw : { name: raw };
  const name = displayText(item.name || item.title || item.label, `Особенность ${index + 1}`);
  const description = displayText(item.description || item.text || item.details || item.desc, "");
  const activation = displayText(item.action_type || item.activation || item.casting_time || item.resource, "");
  const classResource = resolveFeatureClassResource(entry || {}, item, name, description);
  const explicitCost = Number(item.class_resource_cost ?? item.resource_cost ?? item.cost);
  const classResourceCost = classResource ? Math.max(1, Number.isFinite(explicitCost) ? explicitCost : 1) : 0;
  return {
    id: displayText(item.id || item.key || item.slug, `feature-${index}`),
    name: clampText(name, 64),
    description: clampText(description, 180),
    activation,
    resource: inferActionResource(`${activation} ${description}`, "free_action"),
    source_class_id: displayText(item.source_class_id || item.class_id || classResource?.source_class_id, ""),
    source_class_name: displayText(item.source_class_name || item.class_name || classResource?.source_class_name, ""),
    class_resource_id: displayText(classResource?.id, ""),
    class_resource_key: displayText(classResource?.key, ""),
    class_resource_label: displayText(classResource?.label, ""),
    class_resource_cost: classResourceCost,
    class_resource_current: classResource?.current ?? null,
    class_resource_total: classResource?.total ?? null,
    class_resource_formula: displayText(classResource?.formula, ""),
  };
}

function getEntryFeatures(entry) {
  const raw = [
    ...safeArray(entry?.features),
    ...safeArray(entry?.snapshot?.features),
    ...safeArray(entry?.bestiary_summary?.features),
  ];
  const seen = new Set();
  return raw.map((item, index) => normalizeFeatureOption(item, index, entry)).filter((feature) => {
    const key = `${feature.name}|${feature.resource}`.toLowerCase();
    if (!feature.name || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 18);
}

function hasEntryFeature(entry, pattern) {
  return getEntryFeatures(entry).some((feature) => pattern.test(`${feature.name} ${feature.description}`));
}

function renderSpellPresetSelect(current) {
  const spells = getEntrySpells(current);
  if (!spells.length) {
    return `<label><span>Заклинание из LSS</span><select data-combat-roll-field="spell_preset"><option value="">В LSS нет доступных заклинаний — ручной ввод</option></select></label>`;
  }
  return `
    <label>
      <span>Заклинание из LSS</span>
      <select data-combat-roll-field="spell_preset">
        ${spells.map((spell, index) => {
          const levelLabel = spell.level ? `${spell.level} круг` : "заговор";
          const slotLabel = spell.level && Number.isFinite(spell.slot.remaining) ? ` • ячеек ${spell.slot.remaining}/${spell.slot.total}` : "";
          return `
            <option
              value="${escapeHtml(String(index))}"
              data-spell-id="${escapeHtml(spell.id)}"
              data-spell-name="${escapeHtml(spell.name)}"
              data-spell-level="${escapeHtml(String(spell.level))}"
              data-spell-resource="${escapeHtml(spell.resource)}"
              data-spell-mode="${escapeHtml(spell.mode)}"
              data-spell-range="${escapeHtml(spell.range)}"
              data-spell-duration="${escapeHtml(spell.duration)}"
              data-spell-effect="${escapeHtml(spell.effect)}"
              data-spell-damage-dice="${escapeHtml(spell.damage_dice)}"
              data-spell-damage-type="${escapeHtml(spell.damage_type)}"
              data-spell-attack-bonus="${escapeHtml(String(spell.attack_bonus || 0))}"
              data-spell-save-dc="${escapeHtml(String(spell.save_dc || 0))}"
              data-spell-source-class-id="${escapeHtml(spell.source_class_id || "")}"
              data-spell-source-class-name="${escapeHtml(spell.source_class_name || "")}"
              data-spell-casting-ability="${escapeHtml(spell.spellcasting_ability || "")}"
              data-spell-save-ability="${escapeHtml(spell.save_ability || "dex")}"
              data-spell-save-result="${escapeHtml(spell.save_success || "none")}"
              data-spell-concentration="${spell.concentration ? "1" : "0"}"
              data-spell-activation="${escapeHtml(spell.activation)}"
              data-spell-slot-remaining="${escapeHtml(String(spell.slot.remaining ?? ""))}"
              data-spell-slot-tracked="${spell.slot.tracked === false ? "0" : "1"}"
              data-spell-prepared="${spell.prepared ? "1" : "0"}"
              data-spell-area-shape="${escapeHtml(spell.area_shape || "single")}"
              data-spell-area-size="${escapeHtml(String(spell.area_size || 0))}"
              data-spell-max-targets="${escapeHtml(String(spell.max_targets || 1))}"
              data-spell-affects="${escapeHtml(spell.affects || "any")}"
              data-spell-upcast-dice="${escapeHtml(spell.upcast_dice || "")}"
              data-spell-upcast-flat="${escapeHtml(String(spell.upcast_flat || 0))}"
              data-spell-upcast-targets="${escapeHtml(String(spell.upcast_targets || 0))}"
              data-spell-upcast-area="${escapeHtml(String(spell.upcast_area || 0))}"
              ${index === 0 ? "selected" : ""}
            >${escapeHtml(spell.name)} • ${escapeHtml(levelLabel)}${spell.source_class_name ? ` • ${escapeHtml(spell.source_class_name)}` : ""} • ${escapeHtml(getTurnResourceMeta(spell.resource).short)}${escapeHtml(slotLabel)}${spell.prepared ? " • подготовлено" : ""}</option>
          `;
        }).join("")}
      </select>
    </label>
  `;
}

function renderAttackPresetSelect(current) {
  const attacks = getEntryAttacks(current);
  if (!attacks.length) {
    return `<label><span>Атака из источника</span><select data-combat-roll-field="attack_preset"><option value="">ручной ввод</option></select></label>`;
  }
  return `
    <label>
      <span>Атака из источника</span>
      <select data-combat-roll-field="attack_preset">
        <option value="">ручной ввод</option>
        ${attacks.map((attack, index) => `
          <option
            value="${escapeHtml(String(index))}"
            data-attack-id="${escapeHtml(attack.id)}"
            data-attack-name="${escapeHtml(attack.name)}"
            data-attack-bonus="${escapeHtml(String(attack.attack_bonus || 0))}"
            data-damage-dice="${escapeHtml(attack.damage_dice || "")}"
            data-damage-type="${escapeHtml(attack.damage_type || "")}"
            data-damage-parts="${escapeHtml(JSON.stringify(safeArray(attack.damage_parts)))}"
            data-attack-range="${escapeHtml(attack.range || "")}"
            data-attack-reach="${escapeHtml(String(attack.reach_ft || 0))}"
            data-attack-type="${escapeHtml(attack.attack_type || "")}"
            title="${escapeHtml(clampText(attack.source_text || attack.name, 180))}"
            ${index === 0 ? "selected" : ""}
          >${escapeHtml(attack.name)}${attack.attack_bonus ? ` • ${attack.attack_bonus > 0 ? "+" : ""}${escapeHtml(String(attack.attack_bonus))}` : ""}${attack.damage_dice ? ` • ${escapeHtml(attack.damage_dice)}` : ""}</option>
        `).join("")}
      </select>
    </label>
  `;
}


function renderAttackSequenceEditor(current, target, entries = []) {
  const attacks = getEntryAttacks(current);
  const profile = getEntryAttackSequenceProfile(current);
  const currentId = String(current?.entry_id || "");
  const targetId = String(target?.entry_id || "");
  const livingTargets = safeArray(entries).filter((entry) => entry && String(entry.entry_id || "") !== currentId && !isDeadEnemy(entry));
  const maxRows = Math.max(1, Math.min(6, profile.max_count || 4));

  const attackOptions = attacks.length
    ? attacks.map((attack) => `<option value="${escapeHtml(attack.id)}" data-attack-name="${escapeHtml(attack.name)}" data-attack-bonus="${escapeHtml(String(attack.attack_bonus || 0))}" data-damage-dice="${escapeHtml(attack.damage_dice || "")}" data-damage-type="${escapeHtml(attack.damage_type || "")}" data-damage-parts="${escapeHtml(JSON.stringify(safeArray(attack.damage_parts)))}" data-attack-range="${escapeHtml(attack.range || "")}" data-attack-reach="${escapeHtml(String(attack.reach_ft || 0))}" data-attack-type="${escapeHtml(attack.attack_type || "")}">${escapeHtml(attack.name)} • ${escapeHtml(formatSignedValue(attack.attack_bonus))}${attack.damage_dice ? ` • ${escapeHtml(attack.damage_dice)}` : ""}${attack.range ? ` • ${escapeHtml(attack.range)}` : ""}</option>`).join("")
    : `<option value="">Ручная атака</option>`;

  const targetOptions = livingTargets.map((entry) => `<option value="${escapeHtml(entry.entry_id)}" data-target-name="${escapeHtml(entry.name || "Цель")}" data-target-ac="${escapeHtml(String(entry.ac || 0))}" ${renderEntryMechanicalOptionData(entry)} ${String(entry.entry_id) === targetId ? "selected" : ""}>${escapeHtml(entry.name || "Цель")} • КД ${escapeHtml(String(entry.ac || 0))} • ${escapeHtml(String(entry.hp_current || 0))}/${escapeHtml(String(entry.hp_max || 0))} HP</option>`).join("");

  return `
    <details class="combat-ref-attack-sequence" data-combat-attack-sequence ${profile.count > 1 ? "open" : ""}>
      <summary>
        <span><strong>${profile.kind === "multiattack" ? "Мультиатака" : profile.count > 1 ? "Серия атак" : "Несколько атак"}</strong><small>${escapeHtml(profile.label)} • действие тратится один раз</small></span>
        <em data-combat-attack-sequence-badge>${escapeHtml(String(profile.count))} атак</em>
      </summary>
      <div class="combat-ref-roll-inline combat-ref-attack-sequence-head">
        <label><span>Атак в действии</span><select data-combat-roll-field="attack_count" data-combat-attack-count>
          ${Array.from({ length: maxRows }, (_, index) => index + 1).map((count) => `<option value="${count}" ${count === profile.count ? "selected" : ""}>${count}</option>`).join("")}
        </select></label>
        <div class="combat-ref-action-mode-note">Каждая атака получает отдельный d20 и отдельный урон. Можно выбрать разные оружие и цели.</div>
      </div>
      <div class="combat-ref-attack-sequence-list" data-combat-attack-sequence-list>
        ${Array.from({ length: maxRows }, (_, index) => {
          const visible = index < profile.count;
          return `<div class="combat-ref-attack-sequence-row ${visible ? "is-active" : ""}" data-combat-attack-sequence-row data-sequence-index="${index}" ${visible ? "" : "hidden"}>
            <strong>Атака ${index + 1}</strong>
            <label><span>Приём</span><select data-combat-sequence-field="attack_id">${attackOptions}</select></label>
            <label><span>Цель</span><select data-combat-sequence-field="target_entry_id"><option value="">Без цели</option>${targetOptions}</select></label>
            <small data-combat-sequence-preview>Отдельный бросок попадания и урона</small>
          </div>`;
        }).join("")}
      </div>
    </details>`;
}

function renderActionModePanel(mode, current, target, entries = []) {
  const actorName = current?.name || "участник";
  const targetName = target?.name || "цель";
  const targetAc = safeNumber(target?.ac, 0);
  const modeCopy = ACTION_MODE_COPY[mode] || ACTION_MODE_COPY.roll;

  const panelHeader = `
    <div class="combat-ref-action-mode-head">
      <strong>${escapeHtml(modeCopy.title)}</strong>
      <small>${escapeHtml(modeCopy.hint)}</small>
    </div>
  `;

  if (mode === "attack") {
    const defaultAttack = getEntryAttacks(current)[0] || {};
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="attack">
        ${panelHeader}
        ${renderAttackPresetSelect(current)}
        <div class="combat-ref-roll-inline">
          <label><span>Приём/оружие</span><input type="text" value="${escapeHtml(defaultAttack.name || "")}" placeholder="Длинный меч / когти / арбалет" data-combat-roll-field="attack_name"></label>
          <label><span>Бонус атаки</span><input type="number" value="${escapeHtml(String(defaultAttack.attack_bonus ?? 0))}" data-combat-roll-field="attack_bonus"></label>
        </div>
        <div class="combat-ref-roll-inline">
          <label><span>Кость урона</span><input type="text" value="${escapeHtml(defaultAttack.damage_dice || "1d8")}" data-combat-roll-field="damage_dice"></label>
          <label><span>Тип урона</span><input type="text" value="${escapeHtml(defaultAttack.damage_type || "")}" placeholder="рубящий / огонь" data-combat-roll-field="damage_type"></label>
        </div>
        <input type="hidden" value="${escapeHtml(defaultAttack.range || "")}" data-combat-roll-field="attack_range">
        <input type="hidden" value="${escapeHtml(String(defaultAttack.reach_ft || 0))}" data-combat-roll-field="attack_reach_ft">
        <input type="hidden" value="${escapeHtml(defaultAttack.attack_type || "")}" data-combat-roll-field="attack_kind">
        ${renderAttackSequenceEditor(current, target, entries)}
        <p class="combat-ref-action-mode-note">${escapeHtml(actorName)} атакует ${escapeHtml(targetName)}. Проверка попадания: d20 + бонус атаки${targetAc ? ` против КД ${targetAc}` : " против КД цели"}. Нат. 20 = крит, нат. 1 = промах. При серии каждая атака считается отдельно.</p>
      </div>
    `;
  }

  if (mode === "spell") {
    const defaultSpell = getEntrySpells(current)[0] || {};
    const spellcasting = current?.spellcasting && typeof current.spellcasting === "object" ? current.spellcasting : {};
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="spell" hidden>
        ${panelHeader}
        ${renderSpellPresetSelect(current)}
        <div class="combat-ref-roll-inline">
          ${renderSpellcastingProfileSelect(current, defaultSpell)}
          ${renderSpellCastLevelSelect(current, defaultSpell)}
        </div>
        <input type="hidden" value="${escapeHtml(defaultSpell.id || "")}" data-combat-roll-field="spell_id">
        <input type="hidden" value="${escapeHtml(defaultSpell.source_class_id || "")}" data-combat-roll-field="spellcasting_class_id">
        <input type="hidden" value="${escapeHtml(defaultSpell.source_class_name || "")}" data-combat-roll-field="spellcasting_class_name">
        <input type="hidden" value="${escapeHtml(defaultSpell.spellcasting_ability || "")}" data-combat-roll-field="spellcasting_ability">
        <input type="hidden" value="${escapeHtml(defaultSpell.damage_dice || "")}" data-combat-roll-field="spell_base_damage_dice">
        <input type="hidden" value="${escapeHtml(defaultSpell.upcast_dice || "")}" data-combat-roll-field="spell_upcast_dice">
        <input type="hidden" value="${escapeHtml(String(defaultSpell.upcast_flat || 0))}" data-combat-roll-field="spell_upcast_flat">
        <input type="hidden" value="${escapeHtml(String(defaultSpell.upcast_targets || 0))}" data-combat-roll-field="spell_upcast_targets">
        <input type="hidden" value="${escapeHtml(String(defaultSpell.upcast_area || 0))}" data-combat-roll-field="spell_upcast_area">
        <input type="hidden" value="${escapeHtml(String(defaultSpell.area_size || 0))}" data-combat-roll-field="spell_base_area_size">
        <input type="hidden" value="${escapeHtml(String(defaultSpell.max_targets || 1))}" data-combat-roll-field="spell_base_max_targets">
        <input type="hidden" value="${escapeHtml(defaultSpell.resource || "action")}" data-combat-roll-field="spell_resource">
        <input type="hidden" value="${escapeHtml(defaultSpell.range || "")}" data-combat-roll-field="spell_range">
        <input type="hidden" value="${escapeHtml(defaultSpell.duration || "")}" data-combat-roll-field="spell_duration">
        <input type="hidden" value="${escapeHtml(defaultSpell.activation || "")}" data-combat-roll-field="spell_activation">
        <input type="hidden" value="${defaultSpell.concentration ? "1" : "0"}" data-combat-roll-field="spell_concentration">
        <div class="combat-ref-roll-inline">
          <label><span>Название</span><input type="text" value="${escapeHtml(defaultSpell.name || "")}" placeholder="Выбери заклинание из LSS" data-combat-roll-field="spell_name"></label>
          <label><span>Круг</span><input type="number" min="0" max="9" value="${escapeHtml(String(defaultSpell.level ?? 0))}" data-combat-roll-field="spell_level"></label>
        </div>
        <div class="combat-ref-roll-inline">
          <label><span>Режим</span><select data-combat-roll-field="spell_mode"><option value="attack" ${defaultSpell.mode === "attack" ? "selected" : ""}>атака заклинанием</option><option value="save" ${defaultSpell.mode === "save" ? "selected" : ""}>спасбросок цели</option><option value="effect" ${!defaultSpell.mode || defaultSpell.mode === "effect" ? "selected" : ""}>эффект без броска</option></select></label>
          <label><span>Бонус атаки</span><input type="number" value="${escapeHtml(String(defaultSpell.attack_bonus ?? spellcasting.attack_bonus ?? 0))}" data-combat-roll-field="spell_attack_bonus"></label>
          <label><span>Сл / DC</span><input type="number" min="0" value="${escapeHtml(String(defaultSpell.save_dc ?? spellcasting.save_dc ?? 0))}" data-combat-roll-field="save_dc"></label>
        </div>
        <div class="combat-ref-roll-inline">
          <label><span>Спасбросок цели</span><select data-combat-roll-field="spell_save_ability">${renderAbilityOptions(defaultSpell.save_ability || "dex")}</select></label>
          <label><span>При успехе</span><select data-combat-roll-field="spell_save_result"><option value="none" ${defaultSpell.save_success !== "half" && defaultSpell.save_success !== "full" ? "selected" : ""}>без урона</option><option value="half" ${defaultSpell.save_success === "half" ? "selected" : ""}>половина урона</option><option value="full" ${defaultSpell.save_success === "full" ? "selected" : ""}>полный урон</option></select></label>
          <label><span>Режим броска цели</span><select data-combat-roll-field="save_roll_mode"><option value="normal">обычный</option><option value="advantage">с преимуществом</option><option value="disadvantage">с помехой</option></select></label>
        </div>
        <div class="combat-ref-roll-inline">
          <label><span>Кость урона</span><input type="text" value="${escapeHtml(defaultSpell.damage_dice || "")}" placeholder="например 8d6" data-combat-roll-field="damage_dice"></label>
          <label><span>Тип урона</span><input type="text" value="${escapeHtml(defaultSpell.damage_type || "")}" placeholder="огонь / холод" data-combat-roll-field="damage_type"></label>
        </div>
        ${renderSpellMultiTargetSelector(entries, current, target, defaultSpell)}
        <label><span>Эффект</span><input type="text" value="${escapeHtml(defaultSpell.effect || "")}" placeholder="описание эффекта, область, состояние" data-combat-roll-field="spell_effect"></label>
        <div class="combat-ref-spell-meta" data-combat-spell-meta>${defaultSpell.name ? `${escapeHtml(defaultSpell.activation || "Действие")} • ${escapeHtml(defaultSpell.range || "дальность не указана")}${defaultSpell.concentration ? " • концентрация" : ""}` : "Выбери заклинание: время, ресурс, дальность и параметры подставятся из LSS."}</div>
      </div>
    `;
  }

  if (mode === "movement") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="movement" hidden>
        ${panelHeader}
        <div class="combat-ref-roll-inline">
          <label><span>Дистанция, фт.</span><input type="number" min="0" value="0" data-combat-roll-field="movement_cost"></label>
          <label><span>Тип движения</span><input type="text" value="" placeholder="шаг / рывок / полёт / лазание" data-combat-roll-field="movement_type"></label>
        </div>
        <p class="combat-ref-action-mode-note">Сейчас движение пишется в журнал и отправляет resource=movement. Позже это свяжется с мини-картой, высотой, укрытиями и видимостью.</p>
      </div>
    `;
  }

  if (mode === "save") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="save" hidden>
        ${panelHeader}
        <div class="combat-ref-roll-inline">
          <label><span>Характеристика</span><select data-combat-roll-field="ability">${renderAbilityOptions("dex")}</select></label>
          <label><span>Сл</span><input type="number" min="0" value="0" data-combat-roll-field="save_dc"></label>
        </div>
      </div>
    `;
  }

  if (mode === "check") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="check" hidden>
        ${panelHeader}
        <div class="combat-ref-roll-inline">
          <label><span>Характеристика</span><select data-combat-roll-field="ability">${renderAbilityOptions("str")}</select></label>
          <label><span>Навык</span><input type="text" value="" placeholder="Атлетика / Скрытность" data-combat-roll-field="skill_name"></label>
        </div>
      </div>
    `;
  }

  if (mode === "damage" || mode === "heal") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="${escapeHtml(mode)}" hidden>
        ${panelHeader}
        <p class="combat-ref-action-mode-note">Число в поле “Урон/леч.” будет применено к выбранной цели. Куб нужен для записи броска в журнал.</p>
      </div>
    `;
  }

  if (mode === "effect") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="effect" hidden>
        ${panelHeader}
        <div class="combat-ref-roll-inline">
          <label><span>Состояние</span><input type="text" value="" placeholder="Горение / Ослеплён / Баф" data-combat-roll-field="effect_name"></label>
          <label><span>Длительность</span><input type="text" value="" placeholder="1 раунд / сцена" data-combat-roll-field="duration"></label>
        </div>
      </div>
    `;
  }

  if (mode === "note") {
    return `
      <div class="combat-ref-action-mode" data-combat-action-mode="note" hidden>
        ${panelHeader}
        <p class="combat-ref-action-mode-note">Заметка отправляется в журнал без расхода действия. Используй для решений GM, описаний и ручных уточнений боя.</p>
      </div>
    `;
  }

  return `
    <div class="combat-ref-action-mode" data-combat-action-mode="roll" hidden>
      ${panelHeader}
    </div>
  `;
}

function renderActionModePanels(current, target, entries = []) {
  return ["attack", "spell", "damage", "heal", "movement", "save", "check", "effect", "note", "roll"].map((mode) => renderActionModePanel(mode, current, target, entries)).join("");
}


function getResourceUiMeta(resources, key) {
  const ready = key === "none" ? true : getResourceAvailability(resources, key);
  const movementRemaining = safeNumber(resources?.movement_remaining, 0);
  const movementTotal = safeNumber(resources?.movement_total, 0);
  const map = {
    action: {
      icon: ready ? "●" : "✓",
      label: "Действие",
      value: ready ? "доступно" : "потрачено",
      state: ready ? "ready" : "spent",
    },
    bonus_action: {
      icon: ready ? "◆" : "✓",
      label: "Бонус",
      value: ready ? "доступен" : "потрачен",
      state: ready ? "ready" : "spent",
    },
    movement: {
      icon: movementRemaining > 0 ? "⇢" : "✓",
      label: "Движение",
      value: `${movementRemaining}/${movementTotal} фт.`,
      state: movementRemaining > 0 ? "ready" : "spent",
    },
    reaction: {
      icon: ready ? "↶" : "✓",
      label: "Реакция",
      value: ready ? "доступна" : "потрачена",
      state: ready ? "ready" : "spent",
    },
    free_action: {
      icon: ready ? "◇" : "✓",
      label: "Свободное",
      value: ready ? "доступно" : "потрачено",
      state: ready ? "ready" : "spent",
    },
    object_interaction: {
      icon: ready ? "○" : "✓",
      label: "Предмет",
      value: ready ? "доступно" : "потрачено",
      state: ready ? "ready" : "spent",
    },
    none: {
      icon: "GM",
      label: "GM",
      value: "не тратит ресурс",
      state: "gm",
    },
  };
  return { ...(map[key] || map.action), ready };
}


function renderActionChoice(options = {}, resources = {}) {
  const mode = options.mode || options.key || "effect";
  const eventType = options.eventType || getActionPreset(mode).eventType || "effect";
  const resource = options.resource || getActionResource(mode) || "none";
  const ready = resource === "none" ? true : getResourceAvailability(resources, resource);
  const disabled = Boolean(options.disabled || !ready);
  const detail = options.detail || "";
  const label = options.label || getActionPreset(mode).label || "Действие";
  return `
    <button
      type="button"
      class="combat-ref-action-choice ${options.kind ? `is-${escapeHtml(options.kind)}` : ""}"
      data-combat-action="action-template"
      data-combat-template-action="${escapeHtml(mode)}"
      data-combat-template-event="${escapeHtml(eventType)}"
      data-combat-template-resource="${escapeHtml(resource)}"
      data-combat-template-label="${escapeHtml(label)}"
      data-combat-template-dice="${escapeHtml(options.dice ?? getActionPreset(mode).dice ?? "d20")}"
      data-combat-template-reason="${escapeHtml(options.reason || label || getActionPreset(mode).reason || "Действие")}"
      ${options.spellResource ? `data-combat-template-spell-resource="${escapeHtml(options.spellResource)}"` : ""}
      ${options.spellId ? `data-combat-template-spell-id="${escapeHtml(options.spellId)}"` : ""}
      ${options.attackId ? `data-combat-template-attack-id="${escapeHtml(options.attackId)}"` : ""}
      ${options.attackName ? `data-combat-template-attack-name="${escapeHtml(options.attackName)}"` : ""}
      ${options.attackBonus !== undefined ? `data-combat-template-attack-bonus="${escapeHtml(String(options.attackBonus))}"` : ""}
      ${options.damageDice ? `data-combat-template-damage-dice="${escapeHtml(options.damageDice)}"` : ""}
      ${options.damageType ? `data-combat-template-damage-type="${escapeHtml(options.damageType)}"` : ""}
      ${options.attackRange ? `data-combat-template-attack-range="${escapeHtml(options.attackRange)}"` : ""}
      ${options.attackReach ? `data-combat-template-attack-reach="${escapeHtml(String(options.attackReach))}"` : ""}
      ${options.attackType ? `data-combat-template-attack-type="${escapeHtml(options.attackType)}"` : ""}
      ${options.effectName ? `data-combat-template-effect-name="${escapeHtml(options.effectName)}"` : ""}
      ${options.classResourceId ? `data-combat-template-class-resource-id="${escapeHtml(options.classResourceId)}"` : ""}
      ${options.classResourceKey ? `data-combat-template-class-resource-key="${escapeHtml(options.classResourceKey)}"` : ""}
      ${options.classResourceLabel ? `data-combat-template-class-resource-label="${escapeHtml(options.classResourceLabel)}"` : ""}
      ${options.classResourceCost ? `data-combat-template-class-resource-cost="${escapeHtml(String(options.classResourceCost))}"` : ""}
      ${options.classResourceCurrent !== null && options.classResourceCurrent !== undefined ? `data-combat-template-class-resource-remaining="${escapeHtml(String(options.classResourceCurrent))}"` : ""}
      ${options.classResourceTotal !== null && options.classResourceTotal !== undefined ? `data-combat-template-class-resource-total="${escapeHtml(String(options.classResourceTotal))}"` : ""}
      ${options.classResourceSourceClassId ? `data-combat-template-class-resource-source-class-id="${escapeHtml(options.classResourceSourceClassId)}"` : ""}
      ${options.monsterActionPayload ? `data-combat-template-monster-action="${escapeHtml(encodeCombatTemplatePayload(options.monsterActionPayload))}"` : ""}
      ${options.monsterDamageParts ? `data-combat-template-monster-damage-parts="${escapeHtml(JSON.stringify(safeArray(options.monsterDamageParts)))}"` : ""}
      ${options.movementType ? `data-combat-template-movement-type="${escapeHtml(options.movementType)}"` : ""}
      ${disabled ? "disabled" : ""}
      title="${escapeHtml(options.hint || (ready ? "Выбрать действие" : "Ресурс уже потрачен"))}"
    >
      <span aria-hidden="true">${escapeHtml(options.icon || getActionPreset(mode).icon || "◇")}</span>
      <strong>${escapeHtml(label)}</strong>
      ${detail ? `<small>${escapeHtml(detail)}</small>` : `<small>${ready ? "доступно" : "недоступно"}</small>`}
    </button>
  `;
}

function formatSignedValue(value = 0) {
  const number = safeNumber(value, 0);
  return number >= 0 ? `+${number}` : String(number);
}

function renderActionSubhead(title, meta = "") {
  return `<div class="combat-ref-action-subhead"><strong>${escapeHtml(title)}</strong>${meta ? `<small>${escapeHtml(meta)}</small>` : ""}</div>`;
}

function renderAttackChoices(current, resource, resources) {
  const attacks = getEntryAttacks(current).slice(0, 8);
  if (!attacks.length) {
    return renderActionChoice({
      mode: "attack",
      resource,
      label: "Ручная атака",
      icon: "⚔",
      detail: "параметры вводятся в карточке",
      reason: "Атака",
      kind: "attack",
    }, resources);
  }
  return attacks.map((attack) => {
    const parts = [
      `${formatSignedValue(attack.attack_bonus)} к попаданию`,
      attack.damage_dice ? `${attack.damage_dice}${attack.damage_type ? ` ${attack.damage_type}` : ""}` : "урон не указан",
    ];
    return renderActionChoice({
      mode: "attack",
      resource,
      label: attack.name,
      icon: "⚔",
      detail: parts.join(" • "),
      reason: attack.name,
      attackId: attack.id,
      attackName: attack.name,
      attackBonus: attack.attack_bonus,
      damageDice: attack.damage_dice,
      damageType: attack.damage_type,
      attackRange: attack.range,
      attackReach: attack.reach_ft,
      attackType: attack.attack_type,
      hint: `${attack.name}: ${parts.join("; ")}`,
      kind: "attack",
    }, resources);
  }).join("");
}

function renderSpellChoices(current, resource, resources) {
  const spells = getEntrySpells(current).filter((spell) => spell.resource === resource).slice(0, 10);
  if (!spells.length) return "";
  return spells.map((spell) => {
    const slot = spell.level > 0 && Number.isFinite(spell.slot?.remaining)
      ? ` • ячеек ${spell.slot.remaining}/${spell.slot.total}`
      : "";
    const level = spell.level > 0 ? `${spell.level} круг` : "заговор";
    const mechanic = spell.mode === "attack"
      ? `${formatSignedValue(spell.attack_bonus)} атака`
      : spell.mode === "save"
        ? `Сл ${spell.save_dc || "?"}${spell.save_ability ? ` ${spell.save_ability}` : ""}`
        : "эффект";
    return renderActionChoice({
      mode: "spell",
      eventType: "spell",
      resource,
      spellResource: resource,
      spellId: spell.id,
      label: spell.name,
      icon: spell.level > 0 ? "✦" : "✧",
      detail: `${level}${spell.source_class_name ? ` • ${spell.source_class_name}` : ""} • ${mechanic}${slot}`,
      reason: spell.name,
      disabled: spell.level > 0 && Number.isFinite(spell.slot?.remaining) && spell.slot.remaining <= 0,
      hint: [spell.activation, spell.range, spell.effect].filter(Boolean).join(" • ") || spell.name,
      kind: "spell",
    }, resources);
  }).join("");
}


function renderFeatureChoices(current, resource, resources) {
  return getEntryFeatures(current)
    .filter((feature) => feature.resource === resource)
    .slice(0, 8)
    .map((feature) => {
      const tracked = Number.isFinite(Number(feature.class_resource_current)) && Number.isFinite(Number(feature.class_resource_total));
      const resourceText = feature.class_resource_id
        ? tracked
          ? `${feature.class_resource_label}: ${feature.class_resource_current}/${feature.class_resource_total}`
          : `${feature.class_resource_label}${feature.class_resource_formula ? ` • ${feature.class_resource_formula}` : ""}`
        : "";
      const unavailable = tracked && Number(feature.class_resource_current) < Math.max(1, safeNumber(feature.class_resource_cost, 1));
      return renderActionChoice({
        mode: "effect",
        eventType: "effect",
        resource,
        icon: "✦",
        label: feature.name,
        detail: [clampText(feature.description || feature.activation, 42), resourceText].filter(Boolean).join(" • "),
        reason: feature.name,
        effectName: feature.name,
        hint: feature.description || feature.activation || feature.name,
        disabled: unavailable,
        classResourceId: feature.class_resource_id,
        classResourceKey: feature.class_resource_key,
        classResourceLabel: feature.class_resource_label,
        classResourceCost: feature.class_resource_cost,
        classResourceCurrent: feature.class_resource_current,
        classResourceTotal: feature.class_resource_total,
        classResourceSourceClassId: feature.source_class_id,
      }, resources);
    }).join("");
}


function getMonsterActionMode(action = {}) {
  if (action.action_kind === "attack" || action.action_kind === "multiattack") return "attack";
  if (action.action_kind === "save") return "spell";
  return "effect";
}

function getMonsterActionIcon(action = {}) {
  if (action.action_kind === "multiattack") return "⚔⚔";
  if (action.action_kind === "attack") return "⚔";
  if (action.action_kind === "save") return "🛡";
  if (action.activation === "reaction") return "↶";
  if (action.activation === "legendary_action") return "★";
  if (action.activation === "lair_action") return "⌂";
  if (action.activation === "mythic_action") return "✹";
  return "✦";
}

function renderMonsterActionChoices(current, section, resource, resources) {
  const sectionActions = getEntryMonsterActions(current)[section] || [];
  return sectionActions
    .filter((action) => action.action_kind !== "multiattack")
    .map((action) => {
      const state = getMonsterActionResourceState(current, action);
      const damageText = action.damage_parts.length
        ? action.damage_parts.map((part) => `${part.dice || part.average || "?"}${part.type ? ` ${part.type}` : ""}`).join(" + ")
        : action.save_dc
          ? `Сл ${action.save_dc} • ${action.save_ability.toUpperCase()}`
          : action.automation === "card"
            ? "карточка / решение GM"
            : "эффект";
      const detail = [damageText, state.tracked ? getMonsterResourceDisplay(state) : "", action.automation === "gm_confirm" ? "подтверждает GM" : action.automation === "card" ? "ручное применение" : "авто"].filter(Boolean).join(" • ");
      return renderActionChoice({
        mode: getMonsterActionMode(action),
        eventType: action.action_kind === "save" ? "spell" : action.action_kind === "attack" ? "attack" : "effect",
        resource,
        icon: getMonsterActionIcon(action),
        label: action.name,
        detail,
        reason: action.name,
        effectName: action.name,
        attackId: action.id,
        attackName: action.name,
        attackBonus: action.attack_bonus,
        damageDice: action.damage_dice,
        damageType: action.damage_type,
        monsterDamageParts: action.damage_parts,
        attackRange: action.range,
        attackReach: action.reach_ft,
        attackType: action.attack_type,
        disabled: !state.ok,
        hint: action.description || action.name,
        monsterActionPayload: {
          ...action,
          turn_resource: resource,
          monster_resource_id: state.resource_id,
          monster_resource_kind: state.resource_kind || "",
          monster_resource_label: state.label || "",
          monster_resource_cost: state.cost || 0,
          monster_resource_current: state.current,
          monster_resource_max: state.max,
        },
      }, resources);
    }).join("");
}

function renderMonsterMultiattackChoices(current, resource, resources) {
  const actions = getEntryMonsterActions(current).actions;
  return getEntryMonsterMultiattacks(current).map((profile) => {
    const sourceAction = actions.find((action) => String(action.id) === String(profile.action_id)) || normalizeMonsterActionOption({
      id: profile.action_id || profile.id,
      name: profile.name,
      action_kind: "multiattack",
      activation: "action",
      automation: profile.automation,
      description: profile.source_text,
      multiattack_profile: profile,
    }, 0, "actions");
    return renderActionChoice({
      mode: "attack",
      eventType: "attack",
      resource,
      icon: "⚔⚔",
      label: profile.name,
      detail: `${profile.count} атак • ${profile.mode === "fixed" ? "фиксированная последовательность" : "выбор GM"}`,
      reason: profile.name,
      hint: profile.source_text || profile.name,
      monsterActionPayload: {
        ...sourceAction,
        action_kind: "multiattack",
        multiattack_profile: profile,
        turn_resource: resource,
      },
    }, resources);
  }).join("");
}

function renderMonsterRechargeControls(current) {
  return getEntryMonsterResources(current)
    .filter((resource) => resource.kind === "recharge" && (!resource.ready || resource.current === 0))
    .map((resource) => `
      <button
        type="button"
        class="combat-ref-action-choice is-monster-recharge"
        data-combat-action="monster-recharge"
        data-combat-entry-id="${escapeHtml(current.entry_id)}"
        data-combat-monster-resource-id="${escapeHtml(resource.id)}"
        data-combat-monster-recharge-min="${escapeHtml(String(resource.recharge_min))}"
        data-combat-monster-recharge-max="${escapeHtml(String(resource.recharge_max))}"
        title="Бросить ${escapeHtml(resource.recharge_roll || "1d6")} на перезарядку"
      ><span aria-hidden="true">⟳</span><strong>${escapeHtml(resource.name)}</strong><small>перезарядка ${escapeHtml(String(resource.recharge_min))}${resource.recharge_max !== resource.recharge_min ? `–${escapeHtml(String(resource.recharge_max))}` : ""} на d6</small></button>
    `).join("");
}


function renderResourceActionGroup(current, resource, canManage, resources) {
  const spells = getEntrySpells(current).filter((spell) => spell.resource === resource);
  const features = renderFeatureChoices(current, resource, resources);
  const attacks = getEntryAttacks(current);
  const monster = isMonsterCombatEntry(current);
  const monsterSections = monster ? getEntryMonsterActions(current) : null;
  const nimbleEscape = hasEntryFeature(current, /(проворн\w*\s+побег|nimble\s+escape)/i);
  let body = "";

  if (resource === "action") {
    if (monster) {
      const multiattacks = renderMonsterMultiattackChoices(current, resource, resources);
      const monsterActions = renderMonsterActionChoices(current, "actions", resource, resources);
      const recharge = renderMonsterRechargeControls(current);
      body = [
        renderActionSubhead("Статблок монстра", `${safeArray(monsterSections.actions).length} действий`),
        multiattacks,
        monsterActions,
        recharge ? renderActionSubhead("Перезарядка") : "",
        recharge,
        renderActionSubhead("Стандартные действия"),
        renderActionChoice({ mode: "check", resource, label: "Проверка", icon: "◇", detail: "характеристика / навык" }, resources),
        renderActionChoice({ mode: "movement", eventType: "move", resource, label: "Рывок", icon: "⇢", detail: "+ базовая скорость", reason: "Рывок действием", movementType: "Рывок" }, resources),
        renderActionChoice({ mode: "effect", eventType: "effect", resource, label: "Отступление", icon: "↝", detail: "не провоцирует атаку", reason: "Отступление действием", effectName: "Отступление" }, resources),
        features ? renderActionSubhead("Пассивы и особенности") : "",
        features,
      ].join("");
    } else {
      body = [
        renderActionSubhead("Атаки", attacks.length ? `${attacks.length} из боевого профиля` : "ручной режим"),
        renderAttackChoices(current, resource, resources),
        spells.length ? renderActionSubhead("Заклинания") + renderSpellChoices(current, resource, resources) : "",
        renderActionSubhead("Стандартные действия"),
        renderActionChoice({ mode: "check", resource, label: "Проверка", icon: "◇", detail: "навык / характеристика" }, resources),
        renderActionChoice({ mode: "movement", eventType: "move", resource, label: "Рывок", icon: "⇢", detail: "+ базовая скорость", reason: "Рывок действием", movementType: "Рывок" }, resources),
        renderActionChoice({ mode: "effect", eventType: "effect", resource, label: "Отступление", icon: "↝", detail: "не провоцирует атаку", reason: "Отступление действием", effectName: "Отступление" }, resources),
        renderActionChoice({ mode: "effect", eventType: "effect", resource, label: "Уклонение", icon: "◈", detail: "Помеха видимым атакующим", reason: "Уклонение", effectName: "Уклонение" }, resources),
        features ? renderActionSubhead("Особенности") : "",
        features,
      ].join("");
    }
  } else if (resource === "bonus_action") {
    const monsterActions = monster ? renderMonsterActionChoices(current, "bonus_actions", resource, resources) : "";
    body = [
      monsterActions ? renderActionSubhead("Бонусные действия монстра", `${safeArray(monsterSections.bonus_actions).length}`) : "",
      monsterActions,
      spells.length ? renderActionSubhead("Бонусные заклинания", `${spells.length} доступно`) : "",
      renderSpellChoices(current, resource, resources),
      nimbleEscape ? renderActionSubhead("Особенности") : "",
      nimbleEscape ? renderActionChoice({ mode: "effect", eventType: "effect", resource, label: "Отступление", icon: "↝", detail: "Проворный побег", reason: "Проворный побег: Отступление", effectName: "Отступление" }, resources) : "",
      nimbleEscape ? renderActionChoice({ mode: "check", eventType: "check", resource, label: "Скрыться", icon: "◌", detail: "Проворный побег", reason: "Проворный побег: Скрыться" }, resources) : "",
      features,
    ].join("");
  } else if (resource === "movement") {
    const movementRemaining = safeNumber(resources.movement_remaining, 0);
    body = `<div class="combat-ref-movement-bridge"><div><strong>${escapeHtml(String(movementRemaining))} фт. движения осталось</strong><span>Маршрут, сетка, коллизии, высота и подтверждение находятся в панели «Движение хода».</span></div><button type="button" class="btn" data-combat-action="focus-movement">Открыть движение</button></div>`;
  } else if (resource === "reaction") {
    const monsterActions = monster ? renderMonsterActionChoices(current, "reactions", resource, resources) : "";
    body = [
      monsterActions ? renderActionSubhead("Реакции монстра", `${safeArray(monsterSections.reactions).length}`) : "",
      monsterActions,
      spells.length ? renderActionSubhead("Заклинания-реакции", `${spells.length} доступно`) : "",
      renderSpellChoices(current, resource, resources),
      features ? renderActionSubhead("Особенности") : "",
      features,
      renderActionSubhead("Ручная реакция"),
      renderActionChoice({ mode: "save", eventType: "save", resource, label: "Реакция / спасбросок", icon: "↶", detail: "после внешнего триггера", reason: "Реакция" }, resources),
    ].join("");
  } else if (resource === "free_action") {
    body = features;
  } else if (resource === "object_interaction") {
    body = renderActionChoice({ mode: "effect", eventType: "effect", resource, label: "Взаимодействие", icon: "○", detail: "дверь / предмет / рычаг", reason: "Взаимодействие с предметом", effectName: "Взаимодействие с предметом" }, resources);
  } else if (resource === "none" && canManage) {
    const legendary = monster ? renderMonsterActionChoices(current, "legendary_actions", "none", resources) : "";
    const mythic = monster ? renderMonsterActionChoices(current, "mythic_actions", "none", resources) : "";
    const lair = monster ? renderMonsterActionChoices(current, "lair_actions", "none", resources) : "";
    body = [
      legendary ? renderActionSubhead("Легендарные действия", `${safeArray(monsterSections.legendary_actions).length}`) : "",
      legendary,
      mythic ? renderActionSubhead("Мифические действия", `${safeArray(monsterSections.mythic_actions).length}`) : "",
      mythic,
      lair ? renderActionSubhead("Действия логова", `${safeArray(monsterSections.lair_actions).length} • инициатива 20`) : "",
      lair,
      renderActionSubhead("GM-инструменты"),
      renderActionChoice({ mode: "damage", eventType: "damage", resource: "none", label: "Урон", icon: "🔥", detail: "прямое изменение HP" }, resources),
      renderActionChoice({ mode: "heal", eventType: "heal", resource: "none", label: "Лечение", icon: "✚", detail: "прямое изменение HP" }, resources),
      renderActionChoice({ mode: "effect", eventType: "effect", resource: "none", label: "Эффект", icon: "☄", detail: "баф / дебаф / состояние" }, resources),
      renderActionChoice({ mode: "note", eventType: "note", resource: "none", label: "Заметка", icon: "✎", detail: "запись без ресурса" }, resources),
    ].join("");
  }

  return body || `<div class="combat-ref-resource-empty"><strong>Нет доступных действий</strong><span>${escapeHtml(current?.name || "Участник")} не получил действий этого типа из LSS, Бестиария, предметов или эффектов.</span></div>`;
}

const turnTools = {
  cantrip: ["M12 2l2 7 7 2-7 2-2 8-2-8-7-2 7-2z M19 2v5m-2-3h5","Заговоры"],
  spell: ["M12 6Q7 2 2 5v15q5-3 10 0 5-3 10 0V5q-5-3-10 1v14M5 9l4 1m-4 3 4 1m6-4 4-1m-4 5 4-1","Заклинания"],
  class: ["M12 2l8 6-3 11H7L4 8zM4 8h16L12 19z","Умения класса"],
  movement: ["M4 19l7-7-3-3 12-5-5 12-3-3-7 7z","Шаг, высота и манёвры"],
  action: ["M4 20l5-5 M5 11l8 8 M8 14L18 4l3-1-1 4-10 10","Атаки, заклинания и проверки"],
  bonus_action: ["M14 2L5 14h6l-1 8 9-13h-6z","Приёмы за бонусное действие"],
  reaction: ["M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M16 9l-5 5-3-3","Ответ на событие вне своего хода или в свой ход"],
  free_action: ["M12 2l3 7 7 3-7 3-3 7-3-7-7-3 7-3z","Свободные действия"],
  object_interaction: ["M4 8h16l1 13H3z M9 8V5a3 3 0 0 1 6 0v3 M4 12h16 M12 11v4","Взаимодействие с предметом"],
  selection: ["M12 2v5m0 10v5M2 12h5m10 0h5M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0","Карточка выбранной цели"],
  log: ["M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14","События боя и броски"],
  encounter: ["M3 19l9-15 9 15z M12 4v11L3 19m9-4 9 4","Участники и окружение"]
};

export function turnIcon(key) {
  const [path] = turnTools[key] || turnTools.action;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

function renderTurnDock(current, options, gm) {
  const resources = normalizeTurnResources(current || {}, safeNumber(current?.speed,30));
  const tools = options.canAct ? ["movement","action","bonus_action","reaction","free_action","object_interaction"] : [];
  if (options.boardInspector?.includes('data-battle-disclosure="selection"')) tools.push("selection");
  tools.push("log");
  if (gm) tools.push("encounter");
  return `<div class="turn-dock" role="group" aria-label="Команды на карте">${tools.map(key=>{
    const [, hint] = turnTools[key];
    const label = {selection:"Цель",log:"Журнал",encounter:"Сцена"}[key];
    const meta = label ? null : getResourceUiMeta(resources,key);
    const panel = label || key === "movement" ? key : "actions";
    return `<button type="button" class="turn-tool ${meta?.state || "utility"}" aria-expanded="false"
      data-combat-action="turn-tool" data-turn-panel="${panel}" title="${hint}"
      ${meta ? `data-combat-resource-key="${key}" data-combat-resource-ready="${meta.ready ? 1 : 0}"` : ""}>
      ${turnIcon(key)}
      <span>${label || meta.label}</span>${meta ? `<small>${escapeHtml(meta.value)}</small>` : ""}
    </button>`;
  }).join("")}</div>`;
}

function renderActionCards(current, canManage, onBoard = false) {
  const resources = normalizeTurnResources(current || {}, safeNumber(current?.speed, 30));
  const resourceKeys = ["action", "bonus_action", "movement", "reaction", "free_action", "object_interaction"];

  return `
    <section class="combat-ref-actions combat-ref-resource-picker" data-combat-region="actions" data-combat-selected-action="attack" data-combat-selected-resource="action">
      <style data-combat-resource-picker-style>
        .combat-ref-resource-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin:10px 0}
        .combat-ref-resource-tab{display:grid;grid-template-columns:auto 1fr;gap:2px 8px;align-items:center;min-height:54px;padding:8px 10px;border:1px solid rgba(150,204,211,.18);border-radius:13px;background:rgba(3,13,17,.48);color:inherit;text-align:left;cursor:pointer}
        .combat-ref-resource-tab>span{grid-row:1/3;display:grid;place-items:center;width:26px;height:26px;border-radius:999px;border:1px solid rgba(218,183,108,.2);font-size:15px;color:#e8ca83}
        .combat-ref-resource-tab strong{min-width:0;font-size:12px;line-height:1.2;overflow-wrap:anywhere}
        .combat-ref-resource-tab small{min-width:0;font-size:10px;line-height:1.25;color:rgba(220,235,236,.58);overflow-wrap:anywhere}
        .combat-ref-resource-tab.is-active{border-color:rgba(93,220,234,.82);background:rgba(26,111,124,.26);box-shadow:0 0 0 2px rgba(93,220,234,.09)}
        .combat-ref-resource-tab.is-spent{filter:saturate(.35);opacity:.52}
        .combat-ref-resource-tab.is-spent>span{border-color:rgba(124,145,149,.18);color:#8fa0a3}
        .combat-ref-resource-actions{display:grid;grid-template-columns:1fr;gap:8px}
        .combat-ref-resource-actions[hidden]{display:none!important}
        .combat-ref-action-choice{display:grid;grid-template-columns:38px minmax(0,1fr);grid-template-rows:auto auto;gap:2px 9px;align-items:center;min-height:64px;padding:9px 10px;border:1px solid rgba(218,183,108,.18);border-radius:13px;background:rgba(4,12,16,.5);color:inherit;text-align:left;cursor:pointer}
        .combat-ref-action-choice>span{grid-row:1/3;display:grid;place-items:center;width:36px;height:36px;border:1px solid rgba(218,183,108,.18);border-radius:11px;color:#ead08d}
        .combat-ref-action-choice strong{display:block;min-width:0;font-size:13px;line-height:1.25;overflow-wrap:anywhere}
        .combat-ref-action-choice small{display:block;min-width:0;color:rgba(220,233,234,.58);font-size:10px;line-height:1.35;overflow-wrap:anywhere}
        .combat-ref-action-choice:hover:not(:disabled),.combat-ref-action-choice.is-active{border-color:rgba(93,220,234,.78);background:rgba(28,111,123,.24)}
        .combat-ref-action-choice:disabled{cursor:not-allowed;filter:saturate(.25);opacity:.38}
        .combat-ref-resource-empty{grid-column:1/-1;display:grid;gap:4px;padding:14px;border:1px dashed rgba(145,194,201,.18);border-radius:13px;color:rgba(220,233,234,.62)}
        .combat-ref-resource-empty strong{color:#e6d5aa}.combat-ref-resource-empty.is-compact{padding:10px 12px}.combat-ref-action-subhead{grid-column:1/-1;display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-top:5px;padding:5px 2px 2px;color:#e8ca83}.combat-ref-action-subhead strong{font-size:11px;letter-spacing:.06em;text-transform:uppercase}.combat-ref-action-subhead small{color:rgba(220,233,234,.5);font-size:10px}.combat-ref-action-profile{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:8px 0 2px;padding:9px 10px;border:1px solid rgba(141,222,232,.16);border-radius:12px;background:rgba(12,55,63,.14)}.combat-ref-action-profile strong{margin-right:auto;color:#f0d693}.combat-ref-action-profile span{padding:4px 7px;border:1px solid rgba(150,204,211,.14);border-radius:999px;color:rgba(230,241,242,.72);font-size:10px}
        .combat-ref-action-live{margin-top:8px;padding:8px 10px;border:1px solid rgba(141,222,232,.16);border-radius:12px;background:rgba(3,12,16,.44);color:rgba(231,242,243,.78);font-size:12px;font-weight:800}
        .combat-ref-composer-resource{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:9px;padding:8px 10px;border:1px solid rgba(141,222,232,.16);border-radius:12px;background:rgba(17,76,84,.16)}
        .combat-ref-composer-resource strong{color:#f0d693}
        .combat-ref-spell-targeting{display:grid;gap:9px;padding:10px;border:1px solid rgba(93,220,234,.18);border-radius:13px;background:rgba(8,35,41,.34)}
        .combat-ref-spell-targeting-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.combat-ref-spell-targeting-head>div:first-child{display:grid;gap:2px}.combat-ref-spell-targeting-head strong{color:#ead08d}.combat-ref-spell-targeting-head small{color:rgba(220,233,234,.58);font-size:10px}
        .combat-ref-target-tools{display:flex;flex-wrap:wrap;gap:5px}.combat-ref-target-tools button{padding:5px 8px;border:1px solid rgba(145,194,201,.18);border-radius:8px;background:rgba(5,16,20,.72);color:rgba(230,241,242,.74);font-size:10px;cursor:pointer}.combat-ref-target-tools button:hover{border-color:rgba(93,220,234,.6)}
        .combat-ref-multi-target-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;max-height:240px;overflow:auto;padding-right:2px}.combat-ref-multi-target{display:grid;grid-template-columns:30px minmax(0,1fr);grid-template-rows:auto auto;gap:1px 7px;align-items:center;padding:7px;border:1px solid rgba(145,194,201,.13);border-radius:10px;background:rgba(2,10,13,.44);cursor:pointer}.combat-ref-multi-target input{position:absolute;opacity:0;pointer-events:none}.combat-ref-multi-target>span{grid-row:1/3}.combat-ref-multi-target strong{font-size:11px;overflow-wrap:anywhere}.combat-ref-multi-target small{font-size:9px;color:rgba(220,233,234,.52)}.combat-ref-multi-target.is-selected{border-color:rgba(93,220,234,.72);background:rgba(22,94,105,.24);box-shadow:inset 0 0 0 1px rgba(93,220,234,.11)}.combat-ref-multi-target-avatar{width:28px;height:28px;border-radius:8px;overflow:hidden}.combat-ref-multi-target-avatar img{width:100%;height:100%;object-fit:cover}.combat-ref-target-count{font-size:10px;color:rgba(220,233,234,.62)}
        .combat-ref-spell-meta{padding:8px 10px;border:1px dashed rgba(145,194,201,.18);border-radius:11px;color:rgba(220,233,234,.68);font-size:11px}
        .combat-ref-turn-resource b{font-style:normal}
        .combat-ref-turn-resource.is-spent{opacity:.42;filter:saturate(.25)}
        .combat-ref-turn-resource.is-spent b:after{content:" ×";color:#e87970}
        .combat-ref-action-mode-head{display:grid;gap:4px;margin-bottom:10px}
        .combat-ref-action-mode-head strong{display:block;color:#f0d693;font-size:14px;line-height:1.2}
        .combat-ref-action-mode-head small{display:block;color:rgba(224,237,238,.7);font-size:11px;line-height:1.45}
        .combat-ref-movement-bridge{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px;border:1px solid rgba(93,220,234,.2);border-radius:13px;background:rgba(15,71,80,.16)}
        .combat-ref-movement-bridge>div{display:grid;gap:3px}
        .combat-ref-movement-bridge span{color:rgba(220,233,234,.62);font-size:11px;line-height:1.35}
        .combat-ref-gm-drawer{margin-top:10px;border:1px solid rgba(218,183,108,.18);border-radius:13px;background:rgba(29,19,8,.15)}
        .combat-ref-gm-drawer>summary{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 13px;cursor:pointer;color:#e8cb85;font-weight:900;list-style:none}
        .combat-ref-gm-drawer>summary::-webkit-details-marker{display:none}
        .combat-ref-gm-drawer>summary small{color:rgba(222,232,233,.52);font-size:10px;font-weight:700}
        .combat-ref-gm-tools{padding:0 10px 10px}
        .combat-ref-composer-awaiting{display:grid;gap:5px;padding:13px;border:1px dashed rgba(145,194,201,.2);border-radius:12px;color:rgba(221,234,235,.68)}
        .combat-ref-composer-awaiting strong{color:#ead39a}
        .combat-ref-composer.is-awaiting-action [data-combat-composer-body]{display:none!important}
        .combat-ref-composer:not(.is-awaiting-action) [data-combat-composer-awaiting]{display:none!important}
        .master-runtime-movement-panel.is-combat-focus-flash{animation:combatMovementFocus 1.15s ease}
        @keyframes combatMovementFocus{0%,100%{box-shadow:0 0 0 0 rgba(90,220,235,0)}35%{box-shadow:0 0 0 3px rgba(90,220,235,.36)}}
        @media(max-width:1180px){.combat-ref-resource-tabs{grid-template-columns:repeat(2,minmax(0,1fr))}}
        @media(max-width:760px){.combat-ref-resource-tabs,.combat-ref-resource-actions,.combat-ref-multi-target-list{grid-template-columns:1fr}.combat-ref-movement-bridge{align-items:stretch;flex-direction:column}.combat-ref-spell-targeting-head{flex-direction:column}}
      </style>

      ${onBoard ? "" : `<div class="combat-ref-resource-tabs" role="tablist" aria-label="Ресурсы хода">
        ${resourceKeys.map((key, index) => {
          const meta = getResourceUiMeta(resources, key);
          return `
            <button
              class="combat-ref-resource-tab ${index === 0 ? "is-active" : ""} is-${escapeHtml(meta.state)}"
              type="button"
              role="tab"
              aria-selected="${index === 0 ? "true" : "false"}"
              data-combat-action="resource-tab"
              data-combat-resource-key="${escapeHtml(key)}"
              data-combat-resource-ready="${meta.ready ? "1" : "0"}"
            >
              <span>${escapeHtml(meta.icon)}</span>
              <strong>${escapeHtml(meta.label)}</strong>
              <small>${escapeHtml(meta.value)}</small>
            </button>
          `;
        }).join("")}
      </div>`}
      ${resourceKeys.map((key, index) => `
        <div
          class="combat-ref-resource-actions"
          role="tabpanel"
          data-combat-resource-actions="${escapeHtml(key)}"
          ${index === 0 ? "" : "hidden"}
        >${renderResourceActionGroup(current, key, canManage, resources)}</div>
      `).join("")}

      ${canManage ? `
        <details class="combat-ref-gm-drawer">
          <summary><span>Правки мастера</span><small>не тратит ресурсы персонажа</small></summary>
          <div class="combat-ref-resource-actions combat-ref-gm-tools" data-combat-resource-actions="none">
            ${renderResourceActionGroup(current, "none", canManage, resources)}
          </div>
        </details>
      ` : ""}

      <div class="combat-ref-action-live" data-combat-action-live aria-live="polite">
        Действие доступно. Выбери конкретную атаку, заклинание, проверку или боевой манёвр.
      </div>
    </section>
  `;
}

function renderRollBreakdown(roll = null) {
  if (!roll || typeof roll !== "object") return "";
  const rolls = safeArray(roll.rolls || roll.results || roll.parts).map((item) => safeNumber(item, item)).filter((item) => item !== "");
  const modifier = safeNumber(roll.modifier, 0);
  const total = safeNumber(roll.total, 0);
  return `${roll.expression || roll.dice || "бросок"}${rolls.length ? ` [${rolls.join(" + ")}]` : ""}${modifier ? ` ${modifier > 0 ? "+" : ""}${modifier}` : ""} = ${total}`;
}

function renderLogDetails(entry = {}) {
  const rows = [];
  const source = entry.spell_name || entry.attack_name || entry.reason || entry.summary || entry.description;
  if (source) rows.push(["Источник", source]);
  if (safeNumber(entry.spell_level, 0) > 0) {
    const base = safeNumber(entry.spell_level, 0);
    const cast = Math.max(base, safeNumber(entry.spell_cast_level, base));
    rows.push(["Каст", `ячейка ${cast} круга${cast > base ? ` • усиление +${cast - base}` : ""}`]);
  }
  if (entry.damage_dice || entry.spell_base_damage_dice) rows.push(["Формула", entry.damage_dice || entry.spell_base_damage_dice]);
  const rollText = renderRollBreakdown(entry.damage_roll);
  if (rollText) rows.push(["Бросок урона", rollText]);
  if (entry.attack_roll) rows.push(["Бросок атаки", renderRollBreakdown(entry.attack_roll)]);
  if (entry.target_ac) rows.push(["КД цели", entry.target_ac]);
  if (entry.save_total !== undefined) rows.push(["Спасбросок", `${entry.save_total} против Сл ${entry.save_dc || 0} • ${entry.save_success ? "успех" : "провал"}`]);
  if (entry.full_damage !== undefined) rows.push(["До спасброска", entry.full_damage]);
  if (entry.damage_before_traits !== undefined) rows.push(["После спасброска", entry.damage_before_traits]);
  if (entry.damage_adjustment) rows.push(["Защита цели", entry.damage_adjustment]);
  if (entry.damage !== undefined && safeNumber(entry.damage, 0) >= 0) rows.push(["Итоговый урон", safeNumber(entry.damage, 0)]);
  if (entry.hp_before !== undefined || entry.hp_after !== undefined) rows.push(["HP", `${entry.hp_before ?? "?"} → ${entry.hp_after ?? "?"}`]);
  if (entry.temp_hp_absorbed) rows.push(["Временные HP", `поглощено ${entry.temp_hp_absorbed}`]);
  const targets = safeArray(entry.target_results);
  if (targets.length) rows.push(["Цели", targets.map((item) => `${item.target_name || "Цель"}: ${item.save_success === true ? "спаслась" : item.save_success === false ? "провалила" : item.hit ? "попадание" : "промах"}${item.damage !== undefined ? ` • ${item.damage} урона` : ""}`).join("; ")]);
  if (!rows.length) return "";
  return `<details class="combat-ref-log-details"><summary>Расчёт и источник</summary><div>${rows.map(([label, value]) => `<p><strong>${escapeHtml(String(label))}:</strong> ${escapeHtml(String(value))}</p>`).join("")}</div></details>`;
}

function renderCombatLog(combat, options) {
  const filter = String(options.logFilter || "all").trim() || "all";
  const hideSecondary = Boolean(options.hideSecondary);
  // Master Room хранит новые события в начале массива. Сортировка по времени
  // защищает журнал и от старого backend-формата, где события могли идти наоборот.
  const log = safeArray(combat.log)
    .filter((entry) => isLogVisible(entry, filter, hideSecondary))
    .slice()
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
    .slice(0, 30);

  return `
    <section class="combat-ref-log-panel" data-combat-region="log">
      <div class="combat-ref-section-head combat-ref-section-head-sticky">
        ${options.preparationOnly ? "" : `        <div>
          <div class="combat-ref-kicker">Журнал боя</div>
          <h4>Броски, урон, эффекты</h4>
        </div>`}
        <div class="combat-ref-log-filters">
          ${LOG_FILTERS.map((item) => `
            <button class="combat-ref-filter ${filter === item.key ? "is-active" : ""}" type="button" data-combat-action="log-filter" data-combat-log-filter="${escapeHtml(item.key)}">${escapeHtml(item.label)}</button>
          `).join("")}
          <button class="combat-ref-filter ${hideSecondary ? "is-active" : ""}" type="button" data-combat-action="toggle-secondary">Скрыть вторичное</button>
        </div>
      </div>
      <div class="combat-ref-log-list">
        ${log.length ? log.map((entry) => {
          const tone = getLogTone(entry);
          const outcome = getOutcomeLabel(entry);
          return `
            <article class="combat-ref-log-entry combat-ref-log-entry-${escapeHtml(tone)}">
              <div class="combat-ref-log-avatar">${escapeHtml(getLogIcon(entry))}</div>
              <div class="combat-ref-log-main">
                <div class="combat-ref-log-title">${escapeHtml(getLogHeadline(entry))}</div>
                <div class="combat-ref-log-meta">
                  <span>${escapeHtml(formatTime(entry.created_at))}</span>
                  <span>Раунд ${escapeHtml(String(entry.round || combat.round || 1))}</span>
                  ${entry.dice ? `<span>${escapeHtml(entry.dice)}${entry.modifier ? ` ${entry.modifier > 0 ? "+" : ""}${escapeHtml(String(entry.modifier))}` : ""}</span>` : ""}
                  ${entry.visibility && entry.visibility !== "public" ? `<span>${escapeHtml(entry.visibility)}</span>` : ""}
                </div>
                ${renderLogDetails(entry)}
              </div>
              ${outcome ? `<div class="combat-ref-log-outcome">${escapeHtml(outcome)}</div>` : ""}
            </article>
          `;
        }).join("") : `<div class="combat-ref-empty-row">Лог боя пуст. Первый бросок появится здесь.</div>`}
      </div>
    </section>
  `;
}

function renderTargetPanel(combat, target, canManage) {
  const abilities = target?.abilities || {};
  const conditions = safeArray(target?.conditions).filter(Boolean);
  const quickDelta = target ? `
    <div class="combat-ref-target-adjust">
      <input type="number" min="1" value="1" data-combat-delta-entry="${escapeHtml(target.entry_id)}" aria-label="Количество">
      <button class="btn" type="button" data-combat-action="damage" data-combat-entry-id="${escapeHtml(target.entry_id)}">Урон</button>
      <button class="btn" type="button" data-combat-action="heal" data-combat-entry-id="${escapeHtml(target.entry_id)}">Лечение</button>
    </div>
  ` : "";

  return `
    <details class="combat-ref-side-card combat-ref-target-card ${target ? getDispositionClass(target) : ""}" data-combat-region="target">
      <summary class="combat-ref-compact-summary">
        <span class="combat-ref-summary-portrait">${target ? renderPortrait(target, "combat-ref-summary-portrait") : "?"}</span>
        <span class="combat-ref-summary-copy">
          <small>Текущая цель</small>
          <strong>${escapeHtml(target?.name || "Не выбрана")}</strong>
          <em>${target ? `КД ${escapeHtml(String(target.ac || 0))} • HP ${escapeHtml(String(target.hp_current || 0))}/${escapeHtml(String(target.hp_max || 0))}` : "Выбери цель действием"}</em>
        </span>
        <span class="combat-ref-summary-chevron">⌄</span>
      </summary>
      <div class="combat-ref-collapsible-body">
        ${target ? `
          <div class="combat-ref-target-hero">
            <div class="combat-ref-target-portrait">${renderPortrait(target, "combat-ref-target-portrait")}</div>
            <div class="combat-ref-target-stats">
              <div><span>КД ${renderMechanicHelp("armor-class", "?")}</span><strong>${escapeHtml(String(target.ac || 0))}</strong></div>
              <div><span>ХП</span><strong>${escapeHtml(String(target.hp_current || 0))}/${escapeHtml(String(target.hp_max || 0))}</strong></div>
              <div><span>СК</span><strong>${escapeHtml(String(target.speed || 30))} фт.</strong></div>
            </div>
          </div>
          ${renderHpMeter(target, "combat-ref-hp-meter")}
          <div class="combat-ref-target-meta">
            <span>${escapeHtml(getEntityKindLabel(target))}</span>
            ${target.race && !["monster", "enemy"].includes(String(target.race).toLowerCase()) ? `<span>${escapeHtml(target.race)}</span>` : ""}
            ${target.class_name && !["monster", "enemy"].includes(String(target.class_name).toLowerCase()) ? `<span>${escapeHtml(target.class_name)}</span>` : ""}
          </div>
          ${conditions.length ? `
            <div class="combat-ref-condition-list">
              ${conditions.slice(0, 6).map((item) => `<span>${escapeHtml(String(item?.label || item?.name || item))}</span>`).join("")}
            </div>
          ` : `<div class="muted">Состояния не указаны.</div>`}
          <details class="combat-ref-drawer">
            <summary>Характеристики</summary>
            <div class="combat-ref-ability-grid">
              ${[
                ["СИЛ", abilities.str], ["ЛВК", abilities.dex], ["ВЫН", abilities.con],
                ["ИНТ", abilities.int], ["МДР", abilities.wis], ["ХАР", abilities.cha],
              ].map(([label, value]) => `<div><span>${label}</span><strong>${escapeHtml(String(value || 10))}</strong><em>${escapeHtml(getAbilityMod(value || 10))}</em></div>`).join("")}
            </div>
          </details>
          ${canManage ? quickDelta : ""}
        ` : `<div class="combat-ref-empty-row">Выбери цель карточкой действия или в инициативе.</div>`}
      </div>
    </details>
  `;
}

function getCombatSceneReadiness(scene = {}, combat = {}) {
  const entries = safeArray(combat?.entries);
  const positioned = entries.filter((entry) => {
    const token = entry?.scene_state || entry?.position || {};
    return Number.isFinite(Number(token.x)) && Number.isFinite(Number(token.y));
  }).length;
  const walls = safeArray(scene.walls || scene.wall_segments);
  const obstacles = safeArray(scene.obstacles || scene.blockers);
  const zones = safeArray(scene.zones || scene.areas || scene.effects);
  const lights = safeArray(scene.light_sources || scene.lights);
  const notes = [];

  if (!entries.length) notes.push("В бою пока нет токенов.");
  else if (positioned < entries.length) notes.push(`Позиция задана для ${positioned} из ${entries.length} токенов.`);
  if (!walls.length && !obstacles.length) notes.push("Стены и препятствия не заданы: линия видимости и укрытие требуют решения GM.");
  if (!lights.length) notes.push("Отдельные источники света не расставлены: используется общий свет сцены.");
  if (!zones.length) notes.push("Опасные зоны и поверхности пока не заданы.");

  return { positioned, walls, obstacles, zones, lights, notes };
}

function renderEnvironmentPanel(options = {}) {
  const table = options.table || {};
  const combat = options.combat || table.combat || {};
  const scene = combat.scene || table.scene || table.active_scene || {};
  const sceneTitle = scene.map_name || scene.title || scene.name || table.scene_title || table.title || "Сцена боя";
  const light = scene.light || scene.lighting || "обычное освещение";
  const surface = scene.terrain || scene.surface || "обычная поверхность";
  const gridSize = Math.max(1, safeNumber(scene.grid_size_ft ?? scene.grid_size ?? scene.cell_size, 5));
  const width = Math.max(0, safeNumber(scene.width ?? scene.map_width, 0));
  const height = Math.max(0, safeNumber(scene.height ?? scene.map_height, 0));
  const visibility = String(scene.visibility_mode || scene.fog_mode || "party").trim();
  const readiness = getCombatSceneReadiness(scene, combat);
  const geometryCount = readiness.walls.length + readiness.obstacles.length;

  return `
    <details class="combat-ref-side-card combat-ref-env-card" open>
      <summary class="combat-ref-compact-summary combat-ref-compact-summary-text">
        <span class="combat-ref-summary-copy">
          <small>Боевая сцена</small>
          <strong>${escapeHtml(sceneTitle)}</strong>
          <em>${escapeHtml(light)} • клетка ${escapeHtml(String(gridSize))} фт.</em>
        </span>
        <span class="combat-ref-summary-chevron">⌄</span>
      </summary>
      <div class="combat-ref-collapsible-body combat-ref-scene-body">
        <div class="combat-ref-scene-intro">
          <p><strong>Сцена</strong> — игровое поле этой встречи: карта, позиции токенов, свет, стены, укрытия, высота, поверхности и опасные зоны.</p>
          ${renderMechanicHelp("combat-scene", "Что входит в сцену?")}
        </div>
        <div class="combat-ref-scene-facts">
          <div><span>Размер</span><strong>${width && height ? `${escapeHtml(String(width))}×${escapeHtml(String(height))} фт.` : "не указан"}</strong></div>
          <div><span>Сетка</span><strong>${escapeHtml(String(gridSize))} фт.</strong></div>
          <div><span>Свет ${renderMechanicHelp("light-vision", "?")}</span><strong>${escapeHtml(light)}</strong></div>
          <div><span>Поверхность</span><strong>${escapeHtml(surface)}</strong></div>
          <div><span>Геометрия</span><strong>${geometryCount ? `${geometryCount} объектов` : "не задана"}</strong></div>
          <div><span>Зоны</span><strong>${readiness.zones.length ? readiness.zones.length : "нет"}</strong></div>
          <div><span>Токены</span><strong>${readiness.positioned}/${safeArray(combat.entries).length}</strong></div>
          <div><span>Видимость</span><strong>${escapeHtml(visibility)}</strong></div>
        </div>
        ${readiness.notes.length ? `
          <div class="combat-ref-scene-warnings">
            <strong>Что ещё не настроено</strong>
            <ul>${readiness.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>
          </div>
        ` : `<div class="combat-ref-scene-ready">Базовый контракт сцены заполнен.</div>`}
      </div>
    </details>
  `;
}

function renderLastRollPanel(combat) {
  const latestRoll = safeArray(combat.log).filter((entry) => getLogBucket(entry) === "dice" || entry.dice || entry.roll_total).at(-1);
  const total = latestRoll ? getOutcomeLabel(latestRoll) || latestRoll.roll_total || latestRoll.dice || "—" : "—";
  const parts = latestRoll?.dice ? String(latestRoll.dice).replace(/\s+/g, "").split(/[,+]/).filter(Boolean).slice(0, 4) : [];
  return `
    <details class="combat-ref-side-card combat-ref-last-roll-card">
      <summary class="combat-ref-compact-summary combat-ref-compact-summary-text">
        <span class="combat-ref-summary-copy">
          <small>Последний бросок</small>
          <strong>${escapeHtml(String(total))}</strong>
          <em>${latestRoll ? escapeHtml(getLogHeadline(latestRoll)) : "Бросков пока нет"}</em>
        </span>
        <span class="combat-ref-summary-chevron">⌄</span>
      </summary>
      <div class="combat-ref-collapsible-body">
        <div class="combat-ref-last-roll-main">
          ${parts.length ? parts.map((part) => `<span>${escapeHtml(part)}</span>`).join("") : `<span>—</span>`}
          <strong>= ${escapeHtml(String(total))}</strong>
        </div>
      </div>
    </details>
  `;
}


function renderActionComposer(combat, current, target, options = {}) {
  const entries = safeArray(combat.entries);
  const currentId = current?.entry_id || "";
  const targetId = target?.entry_id || "";
  const initialPreset = getActionPreset(options.actionType || "attack");
  const resourceMeta = getTurnResourceMeta(initialPreset.resource || "action");
  const canManage = Boolean(options.canManage);

  return `
    <section class="combat-ref-side-card combat-ref-composer" data-combat-region="composer" data-combat-composer="1" data-selected-action-choice="Атака">
      <div class="combat-ref-player-action-head">
        <div>
          <div class="combat-ref-kicker">Действие</div>
          <h4 data-combat-selected-action-title>Выбери действие</h4>
        </div>

      </div>

      <p class="room-dodge-help">До начала вашего следующего хода видимые вам противники атакуют вас с помехой, а вы совершаете спасброски Ловкости с преимуществом. При недееспособности или скорости 0 защита пропадает. В локальном бою проверьте модификаторы бросков вручную.</p>
      <div class="combat-ref-player-action-route">
        <span><small>Действует</small><strong data-combat-visible-actor>${escapeHtml(current?.name || "GM / система")}</strong></span>
        <b aria-hidden="true">→</b>
        <label>
          <small>Цель</small>
          <select data-combat-roll-field="target_entry_id" data-combat-visible-target-select>
            <option value="">Без цели</option>
            ${entries.map((entry) => `
              <option
                value="${escapeHtml(entry.entry_id)}"
                data-ac="${escapeHtml(String(entry.ac || 0))}"
                data-hp="${escapeHtml(String(entry.hp_current || 0))}"
                data-kind="${escapeHtml(String(entry.entity_kind || entry.entry_type || ""))}"
                ${renderEntryMechanicalOptionData(entry)}
                ${entry.entry_id === targetId ? "selected" : ""}
              >${escapeHtml(entry.name)}</option>
            `).join("")}
          </select>
        </label>
      </div>

      <div class="combat-ref-composer-awaiting" data-combat-composer-awaiting>
        <strong>Выбери действие выше</strong>
        <span>Система подставит атаку, формулу, ресурс и доступные цели из LSS или статблока.</span>
      </div>

      <div data-combat-composer-body>
        <div class="combat-ref-composer-resource">
          <span>Расход хода ${renderMechanicHelp("action", "?")}</span>
          <strong data-combat-composer-resource-label>${escapeHtml(resourceMeta.label)}</strong>
        </div>

        <div class="combat-ref-action-summary" data-combat-action-summary>
          <strong>${escapeHtml(ACTION_MODE_COPY[initialPreset.key]?.title || "Действие")}</strong>
          <span>${escapeHtml(ACTION_MODE_COPY[initialPreset.key]?.hint || "Выбери действие выше.")}</span>
        </div>

        ${renderCombatTargetingPreviewMarkup({})}

        <div class="combat-ref-roll-form combat-ref-player-roll-form">
          <input type="hidden" value="${escapeHtml(initialPreset.key)}" data-combat-roll-field="action_type">
          <input type="hidden" value="${escapeHtml(initialPreset.resource || "action")}" data-combat-roll-field="turn_resource">
          <input type="hidden" value="" data-combat-roll-field="class_resource_id">
          <input type="hidden" value="" data-combat-roll-field="class_resource_key">
          <input type="hidden" value="0" data-combat-roll-field="class_resource_cost">
          <input type="hidden" value="" data-combat-roll-field="class_resource_remaining">
          <input type="hidden" value="" data-combat-roll-field="class_resource_total">
          <input type="hidden" value="" data-combat-roll-field="class_resource_label">
          <input type="hidden" value="" data-combat-roll-field="class_resource_source_class_id">
          <input type="hidden" value="" data-combat-roll-field="monster_action_id">
          <input type="hidden" value="" data-combat-roll-field="monster_action_name">
          <input type="hidden" value="" data-combat-roll-field="monster_action_kind">
          <input type="hidden" value="" data-combat-roll-field="monster_action_activation">
          <input type="hidden" value="" data-combat-roll-field="monster_action_section">
          <input type="hidden" value="" data-combat-roll-field="monster_action_automation">
          <input type="hidden" value="" data-combat-roll-field="monster_action_description">
          <input type="hidden" value="" data-combat-roll-field="monster_resource_id">
          <input type="hidden" value="" data-combat-roll-field="monster_resource_kind">
          <input type="hidden" value="" data-combat-roll-field="monster_resource_label">
          <input type="hidden" value="0" data-combat-roll-field="monster_resource_cost">
          <input type="hidden" value="" data-combat-roll-field="monster_resource_current">
          <input type="hidden" value="" data-combat-roll-field="monster_resource_max">
          <input type="hidden" value="[]" data-combat-roll-field="monster_damage_parts">
          <input type="hidden" value="${escapeHtml(initialPreset.eventType || "attack")}" data-combat-roll-field="event_type">

          <div class="combat-ref-action-mode-stack">${renderActionModePanels(current, target, entries)}</div>

          <button class="btn btn-primary combat-ref-roll-submit" type="button" data-combat-action="roll" data-combat-submit-label>
            Выполнить атаку
          </button>

          <details class="combat-ref-technical-drawer">
            <summary>${canManage ? "Расчёт и ручная настройка GM" : "Показать расчёт"}</summary>
            <div class="combat-ref-technical-grid">
              <label>
                <span>Кто действует</span>
                <select data-combat-roll-field="actor_entry_id">
                  <option value="">Система / GM</option>
                  ${entries.map((entry) => `
                    <option
                      value="${escapeHtml(entry.entry_id)}"
                      data-ac="${escapeHtml(String(entry.ac || 0))}"
                      data-hp="${escapeHtml(String(entry.hp_current || 0))}"
                      data-kind="${escapeHtml(String(entry.entity_kind || entry.entry_type || ""))}"
                      ${renderEntryMechanicalOptionData(entry)}
                      ${entry.entry_id === currentId ? "selected" : ""}
                    >${escapeHtml(entry.name)}</option>
                  `).join("")}
                </select>
              </label>

              <div class="combat-ref-roll-inline" data-combat-generic-roll-row>
                <label data-combat-dice-control>
                  <span>Куб</span>
                  <input type="text" value="${escapeHtml(initialPreset.dice || options.diceType || "d20")}" data-combat-roll-field="dice">
                </label>
                <label data-combat-mod-control>
                  <span>Модификатор</span>
                  <input type="number" value="0" data-combat-roll-field="modifier">
                </label>
                <label data-combat-damage-control>
                  <span>Урон/лечение</span>
                  <input type="number" min="0" value="0" data-combat-roll-field="damage">
                </label>
              </div>

              <label class="combat-ref-technical-reason">
                <span>Описание для журнала</span>
                <input type="text" placeholder="Что происходит" value="${escapeHtml(initialPreset.reason || "")}" data-combat-roll-field="reason">
              </label>
            </div>
          </details>

          <details class="combat-ref-quick-dice-drawer">
            <summary>Быстрые кубы</summary>
            <div class="combat-ref-dice-row" data-combat-quick-dice>
              ${DICE_PRESETS.map((die) => `
                <button
                  class="combat-ref-die ${String(initialPreset.dice || options.diceType || "d20") === die ? "is-active" : ""}"
                  type="button"
                  data-combat-action="quick-die"
                  data-combat-die="${escapeHtml(die)}"
                >${escapeHtml(die.toUpperCase())}</button>
              `).join("")}
            </div>
          </details>
        </div>
      </div>
    </section>
  `;
}

function renderRosterDrawer(combat, canManage, prep = false) {
  const entries = safeArray(combat.entries);
  return `
    <details class="combat-ref-roster-drawer" ${prep ? 'name="prep" data-battle-disclosure="edit-roster"' : entries.length <= 4 ? "open" : ""}>
      <summary>
        <span>${prep ? "Правка участников" : "Участники боя"}</span>
        <em>${escapeHtml(String(entries.length))}</em>
      </summary>
      <div class="combat-ref-roster-grid">
        ${entries.map((entry) => {
          const status = getStatusMeta(entry.status);
          const defeated = isDeadEnemy(entry);
          return `
            <article class="combat-ref-roster-card ${getDispositionClass(entry)} ${defeated ? "is-defeated" : ""} ${escapeHtml(status.className)}" data-combat-entry="${escapeHtml(entry.entry_id)}">
              <div class="combat-ref-roster-top">
                <div class="combat-ref-roster-portrait">${renderPortrait(entry, "combat-ref-roster-portrait")}</div>
                <div>
                  <strong>${defeated ? "✕ " : ""}${escapeHtml(entry.name)}</strong>
                  <small>${escapeHtml(getEntityKindLabel(entry))} • ${escapeHtml(status.label)}${defeated ? " • пропуск хода" : ""}</small>
                </div>
              </div>
              ${renderHpMeter(entry, "combat-ref-hp-meter")}
              <div class="combat-ref-roster-stats">
                <span>HP ${escapeHtml(String(entry.hp_current))}/${escapeHtml(String(entry.hp_max))}</span>
                <span>КД ${escapeHtml(String(entry.ac))}</span>
                <span>Init ${escapeHtml(String(entry.initiative))}</span>
              </div>
              ${canManage ? `
                <details class="combat-ref-drawer combat-ref-roster-edit">
                  <summary>Редактировать</summary>
                  <div class="combat-ref-roster-edit-grid">
                    <input type="text" value="${escapeHtml(entry.name)}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="name" aria-label="Имя">
                    <input type="number" min="0" value="${escapeHtml(String(entry.hp_current))}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="hp_current" aria-label="HP">
                    <input type="number" min="0" value="${escapeHtml(String(entry.hp_max))}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="hp_max" aria-label="HP max">
                    <input type="number" min="0" value="${escapeHtml(String(entry.ac))}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="ac" aria-label="AC">
                    <input type="number" value="${escapeHtml(String(entry.initiative))}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="initiative" aria-label="Initiative">
                    <input type="text" value="${escapeHtml(entry.status)}" data-combat-field-entry="${escapeHtml(entry.entry_id)}" data-combat-field="status" aria-label="Status">
                  </div>
                  <div class="combat-ref-roster-actions">
                    <input type="number" min="1" value="1" data-combat-delta-entry="${escapeHtml(entry.entry_id)}" aria-label="Delta">
                    <button class="btn" type="button" data-combat-action="damage" data-combat-entry-id="${escapeHtml(entry.entry_id)}">Урон</button>
                    <button class="btn" type="button" data-combat-action="heal" data-combat-entry-id="${escapeHtml(entry.entry_id)}">Лечение</button>
                    <button class="btn btn-primary" type="button" data-combat-action="save-combatant" data-combat-entry-id="${escapeHtml(entry.entry_id)}">Сохранить</button>
                    <button class="btn btn-danger" type="button" data-combat-action="remove-entry" data-combat-entry-id="${escapeHtml(entry.entry_id)}">Убрать</button>
                  </div>
                </details>
              ` : ""}
            </article>
          `;
        }).join("")}
      </div>
    </details>
  `;
}


function renderCombatV16Styles() {
  return `
    <style data-combat-v16-player-ui>
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"]{--combat-hostile:#d8565c;--combat-hostile-dark:#6f252a;--combat-ally:#54c890;--combat-neutral:#c7a04c}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-header{position:relative}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-action-choice.is-monster-recharge{border-color:rgba(222,178,91,.45);background:linear-gradient(145deg,rgba(92,63,23,.34),rgba(18,35,39,.54))}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-action-choice.is-monster-recharge span{color:#f0d693}
      .combat-ref-build-chip{display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:3px 8px;border:1px solid rgba(103,223,232,.32);border-radius:999px;background:rgba(18,93,104,.22);color:#8ee9ee;font-size:10px;font-weight:900;white-space:nowrap}
      .combat-ref-player-action-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px}
      .combat-ref-player-action-head h4{margin:1px 0 0;font-size:20px;line-height:1.1}
      .combat-ref-player-action-route{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1.25fr);gap:9px;align-items:end;margin-bottom:10px;padding:10px;border:1px solid rgba(127,208,215,.16);border-radius:13px;background:rgba(4,17,21,.46)}
      .combat-ref-player-action-route>span,.combat-ref-player-action-route>label{display:grid;gap:3px;min-width:0}
      .combat-ref-player-action-route small{color:rgba(225,238,239,.58);font-size:9px;font-weight:900;letter-spacing:.06em;text-transform:uppercase}
      .combat-ref-player-action-route strong{overflow:hidden;color:#f0d89d;text-overflow:ellipsis;white-space:nowrap}
      .combat-ref-player-action-route>b{align-self:center;color:rgba(124,224,231,.62)}
      .combat-ref-player-action-route select{width:100%;min-width:0;padding:8px 10px;border:1px solid rgba(127,208,215,.2);border-radius:10px;background:#07141a;color:#e7f1f2}
      .combat-ref-player-roll-form{display:grid;gap:10px}
      .combat-ref-player-roll-form>.combat-ref-roll-submit{position:sticky;bottom:0;z-index:5;min-height:48px;font-size:15px;box-shadow:0 -8px 24px rgba(2,9,12,.7)}
      .combat-ref-technical-drawer,.combat-ref-quick-dice-drawer{border:1px solid rgba(127,208,215,.14);border-radius:12px;background:rgba(3,13,17,.38)}
      .combat-ref-technical-drawer>summary,.combat-ref-quick-dice-drawer>summary{padding:10px 12px;cursor:pointer;color:rgba(229,239,240,.72);font-size:11px;font-weight:900;list-style:none}
      .combat-ref-technical-drawer>summary::-webkit-details-marker,.combat-ref-quick-dice-drawer>summary::-webkit-details-marker{display:none}
      .combat-ref-technical-drawer>summary:after,.combat-ref-quick-dice-drawer>summary:after{content:"⌄";float:right;color:#78dce5}
      .combat-ref-technical-drawer[open]>summary:after,.combat-ref-quick-dice-drawer[open]>summary:after{transform:rotate(180deg)}
      .combat-ref-technical-grid{display:grid;gap:9px;padding:0 10px 10px}
      .combat-ref-technical-grid>label{display:grid;gap:5px}
      .combat-ref-technical-grid>label>span{color:#d8b96f;font-size:10px;font-weight:900}
      .combat-ref-technical-reason{grid-column:1/-1}
      .combat-ref-quick-dice-drawer .combat-ref-dice-row{padding:0 10px 10px}
      .combat-ref-compact-summary{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:9px;align-items:center;padding:10px 12px;cursor:pointer;list-style:none}
      .combat-ref-compact-summary::-webkit-details-marker{display:none}
      .combat-ref-compact-summary-text{grid-template-columns:minmax(0,1fr) auto}
      .combat-ref-summary-portrait{display:grid;place-items:center;width:38px;height:38px;overflow:hidden;border:1px solid rgba(226,193,116,.25);border-radius:11px;background:#0b171b;color:#ead18f;font-weight:900}
      .combat-ref-summary-portrait img{width:100%;height:100%;object-fit:cover}
      .combat-ref-summary-copy{display:grid;gap:1px;min-width:0}
      .combat-ref-summary-copy small{color:rgba(224,236,237,.5);font-size:9px;font-weight:900;letter-spacing:.06em;text-transform:uppercase}
      .combat-ref-summary-copy strong{overflow:hidden;color:#f1d99f;text-overflow:ellipsis;white-space:nowrap}
      .combat-ref-summary-copy em{overflow:hidden;color:rgba(226,238,239,.66);font-size:10px;font-style:normal;text-overflow:ellipsis;white-space:nowrap}
      .combat-ref-summary-chevron{color:#79dce5;transition:transform .2s ease}
      details[open]>.combat-ref-compact-summary .combat-ref-summary-chevron{transform:rotate(180deg)}
      .combat-ref-collapsible-body{display:grid;gap:10px;padding:0 12px 12px;border-top:1px solid rgba(127,208,215,.1)}
      .combat-ref-side-card[open]>.combat-ref-collapsible-body{padding-top:10px}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-layout{grid-template-columns:minmax(0,1fr) minmax(350px,420px)!important;gap:14px!important;align-items:start!important}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-side{position:sticky!important;top:12px!important;display:grid!important;gap:10px!important;max-height:calc(100vh - 24px)!important;overflow:auto!important;padding-right:3px!important}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-target-card,
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-env-card,
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-last-roll-card{padding:0!important;overflow:hidden}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-actions{order:1}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-composer{order:2}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-target-card{order:3}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-env-card{order:4}
      .combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-last-roll-card{order:5}
      .combat-ref .is-hostile{border-color:rgba(216,86,92,.56)!important}
      .combat-ref .combat-ref-init-card.is-hostile,.combat-ref .combat-ref-roster-card.is-hostile,.combat-ref .combat-ref-turn-banner.is-hostile,.combat-ref .combat-ref-target-card.is-hostile{background:linear-gradient(145deg,rgba(96,30,34,.38),rgba(16,22,25,.72))!important;box-shadow:inset 0 0 0 1px rgba(216,86,92,.12)}
      .combat-ref .combat-ref-init-card.is-hostile.is-active{box-shadow:0 0 0 2px rgba(216,86,92,.55),0 0 24px rgba(216,86,92,.2)!important}
      .combat-ref .is-hostile .combat-ref-hp-meter,.combat-ref .combat-ref-hp-meter.is-hostile{border-color:rgba(216,86,92,.48)!important;background:rgba(83,23,28,.5)!important}
      .combat-ref .combat-mechanic-help{display:inline-grid;place-items:center;min-width:18px;height:18px;margin-left:3px;padding:0 4px;border:1px solid rgba(112,219,228,.3);border-radius:999px;background:rgba(18,83,92,.22);color:#8be4ea;font-size:10px;font-weight:900;cursor:pointer;vertical-align:middle}
      .combat-ref .combat-mechanic-help:hover{border-color:#82e4eb;background:rgba(26,116,128,.35)}
      .combat-mechanic-dialog[hidden]{display:none!important}
      /* Подсказка вынесена в portal document.body и привязана к нажатой кнопке.
         Она больше не зависит от прокрутки/transform родительских панелей Master Room. */
      .combat-mechanic-dialog{position:fixed;inset:0;z-index:10050;display:block;padding:0;background:transparent;pointer-events:none}
      .combat-mechanic-dialog-card{position:fixed;left:var(--combat-help-left,12px);top:var(--combat-help-top,12px);display:grid;gap:10px;width:min(430px,calc(100vw - 24px));max-height:min(560px,calc(100vh - 24px));overflow:auto;padding:17px 18px 16px;border:1px solid rgba(116,221,229,.42);border-radius:16px;background:linear-gradient(145deg,#10242a 0%,#071217 100%);box-shadow:0 20px 65px rgba(0,0,0,.62),0 0 0 1px rgba(116,221,229,.08);pointer-events:auto;overscroll-behavior:contain}
      .combat-mechanic-dialog-card::before{content:"";position:absolute;width:11px;height:11px;background:#0d2026;border-left:1px solid rgba(116,221,229,.42);border-top:1px solid rgba(116,221,229,.42);transform:rotate(45deg);left:var(--combat-help-arrow-left,22px);top:var(--combat-help-arrow-top,-6px)}
      .combat-mechanic-dialog[data-combat-placement="above"] .combat-mechanic-dialog-card::before{top:auto;bottom:-6px;transform:rotate(225deg)}
      .combat-mechanic-dialog-card h3{margin:0;padding-right:34px;color:#efd59a;font-family:serif;font-size:23px;line-height:1.1}
      .combat-mechanic-dialog-card p{margin:0;color:rgba(233,243,244,.82);line-height:1.5}
      .combat-mechanic-dialog-full{display:grid;gap:8px}
      .combat-mechanic-dialog-full p{padding:9px 11px;border-left:2px solid rgba(116,221,229,.24);background:rgba(3,13,17,.32);border-radius:0 10px 10px 0}
      .combat-mechanic-dialog-status{font-size:11px;color:rgba(212,228,230,.58)}
      .combat-ref-scene-body{display:grid;gap:12px}
      .combat-ref-scene-intro{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:11px 12px;border:1px solid rgba(116,221,229,.13);border-radius:13px;background:rgba(5,17,22,.44)}
      .combat-ref-scene-intro p{margin:0;color:rgba(229,239,240,.74);line-height:1.45}
      .combat-ref-scene-intro .combat-mechanic-help{min-width:max-content;height:auto;min-height:28px;padding:5px 9px}
      .combat-ref-scene-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
      .combat-ref-scene-facts>div{display:grid;gap:3px;padding:8px 9px;border:1px solid rgba(116,221,229,.11);border-radius:10px;background:rgba(3,13,17,.26)}
      .combat-ref-scene-facts span{color:rgba(202,220,222,.55);font-size:10px;text-transform:uppercase;letter-spacing:.05em}
      .combat-ref-scene-facts strong{color:#e9efdf;font-size:12px;line-height:1.25}
      .combat-ref-scene-warnings{padding:10px 11px;border:1px solid rgba(220,174,93,.22);border-radius:11px;background:rgba(75,49,16,.13)}
      .combat-ref-scene-warnings>strong{color:#e7c77e;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
      .combat-ref-scene-warnings ul{margin:7px 0 0;padding-left:18px;color:rgba(228,237,231,.68);font-size:11px;line-height:1.42}
      .combat-ref-scene-ready{padding:9px 11px;border:1px solid rgba(93,188,135,.2);border-radius:10px;background:rgba(24,77,50,.13);color:#9ed9b4;font-size:11px}
      .combat-ref-targeting-preview{display:grid;gap:7px;padding:10px 11px;border:1px solid rgba(116,221,229,.14);border-radius:12px;background:rgba(3,14,18,.42)}
      .combat-ref-targeting-preview>div{display:grid;gap:3px}.combat-ref-targeting-preview strong{font-size:11px;color:#e9efdf;text-transform:uppercase;letter-spacing:.04em}.combat-ref-targeting-preview span{font-size:11px;line-height:1.4;color:rgba(222,235,236,.7)}
      .combat-ref-targeting-preview ul{margin:0;padding-left:17px;color:rgba(228,236,232,.67);font-size:10px;line-height:1.35}.combat-ref-targeting-preview.is-ok{border-color:rgba(88,194,133,.3);background:rgba(20,70,45,.16)}.combat-ref-targeting-preview.is-warning{border-color:rgba(222,177,84,.34);background:rgba(87,57,14,.16)}.combat-ref-targeting-preview.is-blocked{border-color:rgba(226,82,88,.42);background:rgba(92,22,27,.2)}.combat-ref-targeting-preview.is-blocked strong{color:#ff9da1}
      .combat-ref-roll-submit:disabled{opacity:.48;cursor:not-allowed;filter:saturate(.55)}
      .combat-mechanic-dialog-card ul{margin:0;padding-left:20px;color:rgba(228,239,240,.78)}
      .combat-mechanic-dialog-source{padding-top:8px;border-top:1px solid rgba(116,221,229,.13);color:rgba(212,228,230,.54);font-size:11px}
      .combat-mechanic-dialog-close{position:absolute;top:9px;right:9px;width:32px;height:32px;border:1px solid rgba(255,255,255,.14);border-radius:10px;background:#071116;color:#e9f3f4;cursor:pointer}
      .combat-mechanic-dialog-close:hover{border-color:rgba(116,221,229,.45);background:#10242a}
      @media(max-width:640px){.combat-mechanic-dialog-card{width:calc(100vw - 16px);max-height:min(62vh,520px);border-radius:14px}.combat-mechanic-dialog-card::before{display:none}}
      @media(max-width:1180px){.combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-layout{grid-template-columns:1fr!important}.combat-ref[data-combat-module="combat-v21-monster-actions-resources"] .combat-ref-side{position:static!important;max-height:none!important;overflow:visible!important}}
      @media(max-width:640px){.combat-ref-player-action-route{grid-template-columns:1fr}.combat-ref-player-action-route>b{display:none}.combat-ref-player-action-route select{min-height:42px}}
    </style>
  `;
}


// В DOM хранится только компактный снимок сцены. Он нужен клиентскому UI,
// чтобы перед броском повторно проверить дальность, укрытие и стены по тем же
// данным, которые сейчас видит игрок. Полный LSS/статблок сюда не дублируется.
function buildCombatSceneRuntimeModel(combat = {}) {
  return {
    scene: combat?.scene && typeof combat.scene === "object" ? combat.scene : {},
    entries: safeArray(combat?.entries).map((entry) => ({
      entry_id: entry.entry_id,
      name: entry.name,
      entry_type: entry.entry_type,
      entity_kind: entry.entity_kind,
      disposition: entry.disposition,
      life_state: entry.life_state,
      status: entry.status,
      scene_state: entry.scene_state && typeof entry.scene_state === "object" ? entry.scene_state : {},
      position: entry.position && typeof entry.position === "object" ? entry.position : undefined,
      size: entry.size,
      reach: entry.reach,
      senses: entry.senses,
      conditions: safeArray(entry.conditions),
      monster_resources: safeArray(entry.monster_resources),
      monster_resources_by_id: entry.monster_resources_by_id && typeof entry.monster_resources_by_id === "object" ? entry.monster_resources_by_id : {},
      legendary_action_points: entry.legendary_action_points && typeof entry.legendary_action_points === "object" ? entry.legendary_action_points : null,
      condition_mechanics: entry.condition_mechanics || entry.combat_profile?.condition_mechanics || {},
      combat_profile: {
        footprint_ft: entry.combat_profile?.footprint_ft,
        height_ft: entry.combat_profile?.height_ft,
        condition_mechanics: entry.combat_profile?.condition_mechanics || {},
      },
    })),
  };
}

function serializeCombatSceneRuntimeModel(combat = {}) {
  return JSON.stringify(buildCombatSceneRuntimeModel(combat))
    .replace(/</g, "\\u003c")
    .replace(/-->/g, "--\\u003e");
}

function hydrateCombatSceneRuntimeModel(root) {
  if (!root) return { scene: {}, entries: [] };
  if (root.__combatSceneRuntimeModel) return root.__combatSceneRuntimeModel;
  const source = root.querySelector("[data-combat-scene-runtime-json]");
  try {
    const parsed = JSON.parse(source?.textContent || "{}");
    root.__combatSceneRuntimeModel = {
      scene: parsed?.scene && typeof parsed.scene === "object" ? parsed.scene : {},
      entries: safeArray(parsed?.entries),
    };
  } catch (error) {
    console.warn("[combat] Не удалось прочитать снимок боевой сцены:", error);
    root.__combatSceneRuntimeModel = { scene: {}, entries: [] };
  }
  return root.__combatSceneRuntimeModel;
}

function getCombatSceneRuntimeEntry(root, entryId) {
  const model = hydrateCombatSceneRuntimeModel(root);
  return safeArray(model.entries).find((entry) => String(entry?.entry_id || "") === String(entryId || "")) || null;
}

function hasExplicitCombatScenePosition(entry) {
  const point = entry?.scene_state || entry?.position || {};
  return Number.isFinite(Number(point.x ?? point.x_ft)) && Number.isFinite(Number(point.y ?? point.y_ft));
}

function buildSceneAttackContract(payload = {}) {
  const isSpell = String(payload.event_type || "").toLowerCase() === "spell";
  const rangeSpec = isSpell
    ? String(payload.spell_range || payload.attack_range || "").trim()
    : String(payload.attack_range || "").trim();
  return {
    range: rangeSpec,
    range_spec: rangeSpec,
    attack_type: String(payload.attack_kind || (isSpell ? "spell" : "") || "").trim(),
    reach_ft: Math.max(0, safeNumber(payload.attack_reach_ft, 0)),
    requires_sight: payload.requires_sight !== false,
    requires_line_of_effect: payload.requires_line_of_effect !== false,
  };
}

function compactCombatSceneTargeting(result = {}) {
  return {
    rules_version: result.rulesVersion || "",
    legal: Boolean(result.legal),
    summary: buildCombatTargetingSummary(result),
    distance_ft: safeNumber(result.measurement?.distanceFt, 0),
    range_band: result.rangeBand || "unknown",
    line_of_sight: Boolean(result.lineOfSight?.available),
    line_of_effect: Boolean(result.lineOfEffect?.available),
    cover: result.cover?.key || "none",
    target_ac_bonus: safeNumber(result.targetAcBonus, 0),
    target_dex_save_bonus: safeNumber(result.targetDexSaveBonus, 0),
    advantage_state: result.advantageState || "normal",
    blockers: safeArray(result.blockers),
    warnings: safeArray(result.warnings),
    explanations: safeArray(result.explanations).map((item) => ({
      key: item.key || "",
      title: item.title || "",
      summary: item.summary || "",
      severity: item.severity || "info",
      glossary_key: item.glossaryKey || "",
    })),
  };
}

function evaluatePayloadSceneTargeting(root, payload = {}, targetId = payload.target_entry_id) {
  const model = hydrateCombatSceneRuntimeModel(root);
  const actor = getCombatSceneRuntimeEntry(root, payload.entry_id);
  const target = getCombatSceneRuntimeEntry(root, targetId);
  if (!actor || !target) {
    return { available: false, reason: "Не выбран действующий участник или цель." };
  }
  if (!hasExplicitCombatScenePosition(actor) || !hasExplicitCombatScenePosition(target)) {
    return {
      available: false,
      reason: "Для проверки сцены расставь оба токена на игровом поле.",
      actor,
      target,
    };
  }
  const result = evaluateCombatTargeting({
    scene: model.scene,
    actor,
    target,
    entries: model.entries,
    attack: buildSceneAttackContract(payload),
  });
  return { available: true, actor, target, result, compact: compactCombatSceneTargeting(result) };
}

function mergeD20Modes(first = "normal", second = "normal") {
  const a = ["advantage", "disadvantage"].includes(String(first)) ? String(first) : "normal";
  const b = ["advantage", "disadvantage"].includes(String(second)) ? String(second) : "normal";
  if (a === "normal") return b;
  if (b === "normal") return a;
  return a === b ? a : "normal";
}

function applySceneTargetingToSinglePayload(root, payload = {}, targetId = payload.target_entry_id) {
  const evaluated = evaluatePayloadSceneTargeting(root, payload, targetId);
  if (!evaluated.available) {
    return {
      ok: true,
      payload: {
        ...payload,
        scene_targeting_available: false,
        scene_targeting_warning: evaluated.reason,
      },
      evaluated,
    };
  }
  const result = evaluated.result;
  if (!result.legal) return { ok: false, payload, evaluated };
  const saveAbility = normalizeAbilityKey(payload.spell_save_ability || payload.ability, "dex");
  const patched = {
    ...payload,
    target_ac: Math.max(0, safeNumber(payload.target_ac, 0) + safeNumber(result.targetAcBonus, 0)),
    target_save_modifier: safeNumber(payload.target_save_modifier, 0) + (saveAbility === "dex" ? safeNumber(result.targetDexSaveBonus, 0) : 0),
    attack_roll_mode: mergeD20Modes(payload.attack_roll_mode, result.advantageState),
    scene_targeting_available: true,
    scene_targeting: evaluated.compact,
    scene_targeting_summary: evaluated.compact.summary,
    scene_explanations: evaluated.compact.explanations,
  };
  return { ok: true, payload: patched, evaluated };
}

function formatSceneTargetingBlockers(evaluated = {}) {
  const blockers = safeArray(evaluated?.result?.blockers);
  return blockers.length ? blockers.join("\n• ") : "Действие запрещено правилами сцены.";
}

function prepareSceneAwarePayload(root, payload = {}) {
  const eventType = String(payload.event_type || "").toLowerCase();
  const spellMode = String(payload.spell_mode || "").toLowerCase();
  const needsTargeting = eventType === "attack" || (eventType === "spell" && ["attack", "save"].includes(spellMode));
  if (!needsTargeting) return { ok: true, payload };

  if (eventType === "attack" && Math.max(1, safeNumber(payload.attack_count, 1)) > 1) {
    const rows = safeArray(payload.attack_sequence);
    const prepared = [];
    for (const row of rows) {
      const merged = { ...payload, ...row, target_entry_id: row.target_entry_id };
      const checked = applySceneTargetingToSinglePayload(root, merged, row.target_entry_id);
      if (!checked.ok) return checked;
      prepared.push({
        ...row,
        target_ac: checked.payload.target_ac,
        attack_roll_mode: checked.payload.attack_roll_mode,
        scene_targeting: checked.payload.scene_targeting,
        scene_targeting_summary: checked.payload.scene_targeting_summary,
        scene_explanations: checked.payload.scene_explanations,
      });
    }
    return { ok: true, payload: { ...payload, attack_sequence: prepared } };
  }

  if (eventType === "spell" && safeArray(payload.multi_targets).length > 1) {
    const prepared = [];
    for (const target of safeArray(payload.multi_targets)) {
      const merged = normalizePayloadTarget(target, payload);
      const checked = applySceneTargetingToSinglePayload(root, merged, target.entry_id);
      if (!checked.ok) return checked;
      prepared.push({
        ...target,
        ac: checked.payload.target_ac,
        save_modifier: checked.payload.target_save_modifier,
        attack_roll_mode: checked.payload.attack_roll_mode,
        scene_targeting: checked.payload.scene_targeting,
        scene_targeting_summary: checked.payload.scene_targeting_summary,
        scene_explanations: checked.payload.scene_explanations,
      });
    }
    return { ok: true, payload: { ...payload, multi_targets: prepared } };
  }

  return applySceneTargetingToSinglePayload(root, payload, payload.target_entry_id);
}

function renderCombatTargetingPreviewMarkup(state = {}) {
  const kind = state.kind || "idle";
  const title = state.title || "Проверка сцены";
  const summary = state.summary || "Выбери действие и цель — здесь появятся дальность, укрытие и линия видимости.";
  const details = safeArray(state.details).filter(Boolean);
  return `
    <div class="combat-ref-targeting-preview is-${escapeHtml(kind)}" data-combat-targeting-preview>
      <div>
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(summary)}</span>
      </div>
      ${details.length ? `<ul>${details.slice(0, 4).map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
    </div>
  `;
}

function updateMapTargetFeedback(root, payload, evaluated) {
  const feedback = root.querySelector("[data-master-map-target-feedback]");
  if (!feedback) return;
  const map = feedback.parentElement;
  const token = Array.from(map.querySelectorAll("[data-master-runtime-map-token-entry]")).find(
    (item) => item.dataset.masterRuntimeMapTokenEntry === payload.target_entry_id
  );
  const composerOpen = root.querySelector('[data-battle-disclosure="actions"]')?.open;
  const explicitlySelected = root.dataset.combatMapTargetSelected === payload.target_entry_id;
  if (!evaluated?.available || (!explicitlySelected && !composerOpen) || !token ||
      token.matches(".is-hidden, .is-vision-hidden, .is-vision-detected")) {
    feedback.hidden = true;
    feedback.textContent = "";
    return;
  }
  const compact = evaluated.compact;
  const coverLabel = compact.cover === "none" ? "" : evaluated.result.cover?.label;
  const rollLabel = { advantage: "преимущество", disadvantage: "помеха" }[compact.advantage_state];
  const distance = `${compact.distance_ft} фт.`;
  feedback.textContent = compact.legal
    ? [distance, coverLabel, rollLabel].filter(Boolean).join(" · ")
    : compact.blockers[0] || compact.summary;
  feedback.title = compact.summary;
  feedback.dataset.blocked = compact.legal ? "0" : "1";
  feedback.style.left = token.style.left;
  feedback.style.top = token.style.top;
  feedback.style.setProperty("--target-feedback-offset", Number.parseFloat(token.style.left) > 50 ? "-100%" : "0%");
  feedback.style.setProperty("--target-feedback-rise", Number.parseFloat(token.style.top) > 62 ? "calc(-100% - 12px)" : "12px");
  feedback.hidden = false;
}

function syncCombatTargetingPreview(root) {
  const preview = root?.querySelector?.("[data-combat-targeting-preview]");
  const submit = root?.querySelector?.("[data-combat-submit-label]");
  if (!preview) return;
  const payload = getRollPayload(root);
  const eventType = String(payload.event_type || "").toLowerCase();
  const spellMode = String(payload.spell_mode || "").toLowerCase();
  const relevant = eventType === "attack" || (eventType === "spell" && ["attack", "save"].includes(spellMode));
  if (!relevant || !payload.target_entry_id) {
    updateMapTargetFeedback(root, payload, null);
    preview.outerHTML = renderCombatTargetingPreviewMarkup({});
    if (submit?.dataset.sceneBlocked === "1") {
      submit.disabled = false;
      delete submit.dataset.sceneBlocked;
    }
    return;
  }
  const evaluated = evaluatePayloadSceneTargeting(root, payload, payload.target_entry_id);
  updateMapTargetFeedback(root, payload, evaluated);
  if (!evaluated.available) {
    preview.outerHTML = renderCombatTargetingPreviewMarkup({
      kind: "warning",
      title: "Сцена требует настройки",
      summary: evaluated.reason,
    });
    if (submit?.dataset.sceneBlocked === "1") {
      submit.disabled = false;
      delete submit.dataset.sceneBlocked;
    }
    return;
  }
  const compact = evaluated.compact;
  preview.outerHTML = renderCombatTargetingPreviewMarkup({
    kind: compact.legal ? (compact.advantage_state === "disadvantage" || compact.cover !== "none" ? "warning" : "ok") : "blocked",
    title: compact.legal ? "Цель доступна" : "Действие заблокировано",
    summary: compact.summary,
    details: compact.legal
      ? compact.explanations.filter((item) => item.severity !== "info").map((item) => `${item.title}: ${item.summary}`)
      : compact.blockers,
  });
  if (submit) {
    submit.disabled = !compact.legal;
    if (!compact.legal) submit.dataset.sceneBlocked = "1";
    else delete submit.dataset.sceneBlocked;
  }
}

function renderCombatMechanicDialog() {
  return `
    <div class="combat-mechanic-dialog" data-combat-mechanic-dialog hidden>
      <section class="combat-mechanic-dialog-card" role="dialog" aria-modal="true" aria-labelledby="combatMechanicDialogTitle">
        <button class="combat-mechanic-dialog-close" type="button" data-combat-action="close-mechanic-dialog" aria-label="Закрыть">×</button>
        <div class="combat-ref-kicker">Подсказка механики</div>
        <h3 id="combatMechanicDialogTitle" data-combat-mechanic-title>Механика</h3>
        <p data-combat-mechanic-short>Описание загружается…</p>
        <div class="combat-mechanic-dialog-full" data-combat-mechanic-full hidden></div>
        <ul data-combat-mechanic-rules hidden></ul>
        <div class="combat-mechanic-dialog-status" data-combat-mechanic-status>Локальная памятка</div>
        <div class="combat-mechanic-dialog-source" data-combat-mechanic-source>D&D Trader</div>
      </section>
    </div>
  `;
}

function serializeReactionQueue(queue) {
  return JSON.stringify(queue || null).replace(/</g, "\\u003c").replace(/-->/g, "--\\u003e");
}

function readRenderedReactionCombat(root) {
  const source = root?.querySelector("[data-combat-reaction-json]");
  const stateSource = root?.querySelector("[data-combat-reaction-state-json]");
  let queue = null, stored = {};
  try { queue = JSON.parse(source?.textContent || "null"); } catch (error) { console.warn("[combat] Не удалось прочитать очередь реакций:", error); }
  try { stored = JSON.parse(stateSource?.textContent || "{}"); } catch (error) { console.warn("[combat] Не удалось прочитать состояние реакций:", error); }
  const runtime = hydrateCombatSceneRuntimeModel(root);
  const remembered = root?.__combatState || stored;
  const runtimeById = new Map(safeArray(runtime?.entries).map((entry) => [String(entry?.entry_id || ""), entry]));
  const entries = safeArray(remembered?.entries).map((entry) => ({ ...entry, ...(runtimeById.get(String(entry?.entry_id || "")) || {}) }));
  return normalizeCombatState({ ...stored, ...(root?.__combatState || {}), entries: entries.length ? entries : safeArray(runtime?.entries), reaction_queue: queue });
}

function renderCombatReactionStyles() {
  return `<style data-combat-reaction-styles>
    .combat-reaction-scrim{position:fixed;inset:0;z-index:3150;display:grid;place-items:center;padding:18px;background:radial-gradient(circle at 50% 35%,rgba(31,83,88,.22),rgba(2,7,11,.82));backdrop-filter:blur(5px)}
    .combat-reaction-card{width:min(560px,100%);max-height:min(760px,calc(100vh - 36px));overflow:auto;border:1px solid rgba(124,218,206,.42);border-radius:22px;padding:20px;background:linear-gradient(145deg,rgba(17,33,39,.99),rgba(6,12,18,.99));box-shadow:0 28px 90px rgba(0,0,0,.7),inset 0 1px rgba(255,255,255,.05);color:#eef8f5}
    .combat-reaction-card__head{display:flex;gap:14px;align-items:flex-start}.combat-reaction-card__icon{display:grid;place-items:center;flex:0 0 48px;height:48px;border-radius:14px;background:rgba(61,183,169,.14);border:1px solid rgba(117,220,207,.3);font-size:25px;color:#7de0d2}
    .combat-reaction-card__kicker{font:700 10px/1.3 inherit;letter-spacing:.15em;text-transform:uppercase;color:#71d8ca}.combat-reaction-card h3{margin:5px 0 3px;font-size:24px}.combat-reaction-card__owner{color:#a7bbb7}
    .combat-reaction-card__description{margin:16px 0;padding:13px 14px;border-radius:13px;background:rgba(255,255,255,.035);line-height:1.5;color:#d9e7e3}
    .combat-reaction-card__meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:12px 0}.combat-reaction-card__meta div{padding:9px;border-radius:11px;background:rgba(3,8,12,.42)}.combat-reaction-card__meta span{display:block;font-size:10px;text-transform:uppercase;color:#73928d}.combat-reaction-card__meta strong{display:block;margin-top:3px;font-size:13px}
    .combat-reaction-card__actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px}.combat-reaction-card__actions .btn{min-width:130px}.combat-reaction-card__progress{height:3px;margin-top:18px;border-radius:99px;background:rgba(255,255,255,.08);overflow:hidden}.combat-reaction-card__progress i{display:block;height:100%;background:#60d0c1}
    @media(max-width:560px){.combat-reaction-card{padding:16px;border-radius:17px}.combat-reaction-card__meta{grid-template-columns:1fr}.combat-reaction-card__actions{flex-direction:column-reverse}.combat-reaction-card__actions .btn{width:100%}}
  </style>`;
}

function renderCombatReactionWindow(combat, options = {}) {
  const queue = combat?.reaction_queue;
  if (!queue || queue.status !== "waiting") return "";
  const cursor = Math.max(0, safeNumber(queue.cursor, 0));
  const candidate = safeArray(queue.candidates)[cursor];
  if (!candidate) return "";
  const reaction = candidate.reaction || {};
  const movement = queue.pending_action?.kind === "movement";
  const mayDecide = !movement || options.reactionDecisionAllowed;
  const labels = { on_hit: "После попадания", on_damage: "После получения урона", on_move: "Выход из досягаемости", on_cast: "Сотворение заклинания", on_save: "Спасбросок" };
  const total = safeArray(queue.candidates).length;
  return `${renderCombatReactionStyles()}<div class="combat-reaction-scrim" data-combat-reaction-window role="presentation">
    <section class="combat-reaction-card" role="dialog" aria-modal="true" aria-labelledby="combatReactionTitle">
      <div class="combat-reaction-card__head"><div class="combat-reaction-card__icon">↶</div><div><div class="combat-reaction-card__kicker">Окно реакции · ${escapeHtml(labels[queue.trigger?.type] || queue.trigger?.type || "Триггер")}</div><h3 id="combatReactionTitle">${escapeHtml(reaction.name || "Реакция")}</h3><div class="combat-reaction-card__owner">Решает: <strong>${escapeHtml(mayDecide ? candidate.owner_name || "Существо" : "другой участник")}</strong></div></div></div>
      <div class="combat-reaction-card__description">${escapeHtml(mayDecide ? reaction.description || "Доступна реакция на возникший триггер." : "Движение приостановлено.")}</div>
      <div class="combat-reaction-card__meta"><div><span>Очередь</span><strong>${cursor + 1} из ${total}</strong></div><div><span>Ресурс</span><strong>${reaction.spends_reaction === false ? "особое окно" : "реакция"}</strong></div><div><span>Исходное действие</span><strong>приостановлено</strong></div></div>
      <div class="combat-reaction-card__actions">${mayDecide ? `
        <button class="btn" type="button" data-combat-action="reaction-skip">Пропустить</button>
        <button class="btn btn-primary" type="button" data-combat-action="reaction-use">${movement ? "Атаковать" : "Использовать"}</button>
      ` : `<p>Ожидание решения о реакции.</p>${options.reactionCancelAllowed ? `
        <button class="btn" type="button" data-combat-action="reaction-cancel-move">Отменить движение</button>` : ""}`}</div>
      <div class="combat-reaction-card__progress"><i style="width:${Math.min(100, ((cursor + 1) / Math.max(1, total)) * 100)}%"></i></div>
    </section>
  </div>`;
}

export function renderCombatModule(options = {}) {
  const combat = normalizeCombatState(options.combat);
  const tableTitle = String(options.tableTitle || options.table?.title || "Battle").trim();
  const canManage = Boolean(options.canManage);

  if (options.preparationOnly) return `
    <div class="combat-module combat-ref room-prep-panels" data-combat-module="${COMBAT_MODULE_VERSION}">
      ${renderCombatV16Styles()}
      ${canManage && combat.entries.length ? renderRosterDrawer(combat, true, true) : ""}
      <details name="prep" data-battle-disclosure="log">
        <summary>Журнал боя</summary>
        ${renderCombatLog(combat, options)}
        ${canManage ? '<button class="btn" type="button" data-master-runtime-action="clear-combat-log">Очистить журнал</button>' : ""}
      </details>
    </div>`;

  if (!combat.entries.length && !combat.active) return renderEmptyCombat(canManage);

  const current = getCurrentTurnEntry(combat);
  const targetCombat = Array.isArray(options.visibleTargetIds)
    ? { ...combat, entries: combat.entries.filter((entry) => options.visibleTargetIds.includes(entry.entry_id)) }
    : combat;
  const target = targetCombat.entries.some((entry) => entry.entry_id !== current?.entry_id)
    ? getSuggestedTarget(targetCombat, current)
    : null;

  return `
    <div class="combat-module combat-ref" data-combat-module="${COMBAT_MODULE_VERSION}" data-combat-active="${combat.active ? "1" : "0"}" data-combat-map-target-selected="${escapeHtml(options.mapTargetSelected || "")}">
      <script type="application/json" data-combat-scene-runtime-json>${serializeCombatSceneRuntimeModel(combat)}</script>
      <script type="application/json" data-combat-reaction-json>${serializeReactionQueue(combat.reaction_queue)}</script>
      <script type="application/json" data-combat-reaction-state-json>${serializeReactionQueue(combat)}</script>
      ${renderCombatV16Styles()}
      ${options.gameBoard ? `
        ${options.gameBoard}
        <section class="combat-board-turn" data-combat-region="turn">
          <div class="combat-board-turn-copy">
            <strong>${options.canAct ? escapeHtml(current?.name || "Ход") : "Ход другого участника"}</strong>

          </div>
          ${renderTurnDock(current,options,canManage)}
          <div class="combat-board-turn-buttons">
            ${options.canAct ? renderCombatEndTurn(combat, canManage) : ""}
          </div>
        </section>
        <div class="combat-board-drawers">
          ${options.boardInspector || ""}
          ${options.canAct ? `<details name="room-turn" data-battle-disclosure="actions" data-combat-targeting-disclosure>
            <summary>Действия</summary>
            <div class="room-action-workspace">
            ${renderActionCards(current, canManage, true)}
            <div class="room-action-execute">
              <button type="button" class="btn room-choose-again" data-combat-action="choose-again">← Другие действия</button>
            ${renderActionComposer(targetCombat, current, target, { diceType: options.diceType, canManage })}
            <details class="room-target-info"><summary>Подробнее о цели</summary>${renderTargetPanel(targetCombat, target, canManage)}</details>
            </div></div>
          </details>` : ""}
          <details name="room-turn" data-battle-disclosure="log">
            <summary>Журнал боя</summary>
            ${renderCombatLog(combat, { logFilter: options.logFilter, hideSecondary: options.hideSecondary })}
            ${renderLastRollPanel(combat)}
          </details>
          ${canManage ? `<details name="room-turn" data-battle-disclosure="encounter">
            <summary>Участники и окружение</summary>
            ${renderRosterDrawer(combat, canManage)}
            ${renderEnvironmentPanel({ ...options, combat })}
          </details>` : ""}
        </div>
      ` : `
      <header class="combat-ref-header">
        <div>
          <div class="combat-ref-kicker">Master Room / Бой</div>
          <h3>${escapeHtml(tableTitle)}</h3>
          <div class="combat-ref-header-sub">Пошаговый экран: инициатива, действия, кубы и журнал боя.</div>
        </div>
        <div class="combat-ref-header-stats">
          <div><span>Сборка</span><strong>v22 Reactions</strong></div>
          <div><span>Раунд</span><strong>${escapeHtml(String(combat.round || 1))}</strong></div>
          <div><span>Участников</span><strong>${escapeHtml(String(combat.entries.length))}</strong></div>
          <div><span>Статус</span><strong>${escapeHtml(combat.active ? "Активен" : "Пауза")}</strong></div>
        </div>
      </header>

      ${renderInitiativeTrack(combat, canManage)}
      ${renderCurrentTurnBanner(current, target, combat, canManage)}

      <div class="combat-ref-layout">
        <main class="combat-ref-main">
          ${renderCombatLog(combat, { logFilter: options.logFilter, hideSecondary: options.hideSecondary })}
          ${renderRosterDrawer(combat, canManage)}
        </main>
        <aside class="combat-ref-side">
          ${renderActionCards(current, canManage)}
          ${renderActionComposer(combat, current, target, { diceType: options.diceType, canManage })}
          ${renderTargetPanel(combat, target, canManage)}
          ${renderEnvironmentPanel({ ...options, combat })}
          ${renderLastRollPanel(combat)}
        </aside>
      </div>
      `}
      ${renderCombatMechanicDialog()}
      ${renderCombatReactionWindow(combat, options)}
    </div>
  `;
}

function getCombatantPatch(root, entryId) {
  const read = (field, fallback = "") => {
    const input = Array.from(root.querySelectorAll("[data-combat-field-entry]")).find((item) =>
      String(item.dataset.combatFieldEntry || "") === String(entryId || "") &&
      String(item.dataset.combatField || "") === field
    );
    return input ? input.value : fallback;
  };

  return {
    name: String(read("name")).trim(),
    hp_current: Math.max(0, safeNumber(read("hp_current"), 0)),
    hp_max: Math.max(0, safeNumber(read("hp_max"), 0)),
    ac: Math.max(0, safeNumber(read("ac"), 0)),
    initiative: safeNumber(read("initiative"), 0),
    status: String(read("status")).trim(),
  };
}

function buildActionReason(payload = {}) {
  const eventType = String(payload.eventType || "roll").trim();
  const actionType = String(payload.actionType || eventType).trim();
  const base = String(payload.baseReason || "").trim();
  const target = payload.targetName ? ` → ${payload.targetName}` : "";
  const extra = payload.extra || {};

  if (eventType === "attack") {
    const name = extra.attack_name || base || "Атака";
    const bonus = safeNumber(extra.attack_bonus, 0);
    const damage = extra.damage_dice ? `; урон ${extra.damage_dice}${extra.damage_type ? ` ${extra.damage_type}` : ""}` : "";
    return `${name}${target}; попадание d20${bonus ? ` ${bonus > 0 ? "+" : ""}${bonus}` : ""}${damage}`;
  }
  if (eventType === "spell") {
    const name = extra.spell_name || base || "Заклинание";
    const level = Number(extra.spell_level || 0) > 0 ? ` ${extra.spell_level} круг` : " заговор/0 круг";
    const mode = extra.spell_mode ? `; режим: ${extra.spell_mode}` : "";
    const dc = extra.save_dc ? `; Сл ${extra.save_dc}` : "";
    const effect = extra.spell_effect ? `; ${extra.spell_effect}` : "";
    return `${name}${target};${level}${mode}${dc}${effect}`;
  }
  if (eventType === "move") {
    const cost = safeNumber(extra.movement_cost, 0);
    const movementType = extra.movement_type ? ` (${extra.movement_type})` : "";
    return `${base || "Движение"}${cost ? `: ${cost} фт.` : ""}${movementType}`;
  }
  if (eventType === "check") {
    const ability = extra.ability_label || extra.ability || "характеристика";
    const skill = extra.skill_name ? ` / ${extra.skill_name}` : "";
    return `${base || "Проверка"}: ${ability}${skill}`;
  }
  if (eventType === "save") {
    const ability = extra.ability_label || extra.ability || "характеристика";
    const dc = extra.save_dc ? ` против Сл ${extra.save_dc}` : "";
    return `${base || "Спасбросок"}: ${ability}${dc}`;
  }
  if (eventType === "damage") {
    return `${base || "Урон"}${target}${payload.damage ? `: ${payload.damage}` : ""}`;
  }
  if (eventType === "heal") {
    return `${base || "Лечение"}${target}${payload.damage ? `: ${payload.damage}` : ""}`;
  }
  if (eventType === "effect") {
    const name = extra.effect_name || base || "Эффект";
    const duration = extra.duration ? ` (${extra.duration})` : "";
    return `${name}${target}${duration}`;
  }
  if (eventType === "note") return base || "Заметка боя";
  return base || ACTION_MODE_COPY[actionType]?.title || "Бросок";
}

function getRollPayload(root) {
  const read = (field, fallback = "") => {
    const input = root.querySelector(`[data-combat-roll-field="${field}"]`);
    return input ? input.value : fallback;
  };
  const optionLabel = (field) => {
    const input = root.querySelector(`[data-combat-roll-field="${field}"]`);
    if (!input || !input.options) return "";
    return input.options[input.selectedIndex]?.textContent?.trim() || "";
  };
  const optionData = (field, key, fallback = "") => {
    const input = root.querySelector(`[data-combat-roll-field="${field}"]`);
    if (!input || !input.options) return fallback;
    return input.options[input.selectedIndex]?.dataset?.[key] ?? fallback;
  };
  const optionJson = (field, key, fallback = []) => {
    const raw = optionData(field, key, "");
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (_error) {
      return fallback;
    }
  };
  const readJson = (field, fallback = []) => {
    const raw = read(field, "");
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(fallback) ? (Array.isArray(parsed) ? parsed : fallback) : parsed;
    } catch (_error) {
      return fallback;
    }
  };

  const eventType = String(read("event_type", "roll")).trim() || "roll";
  const actionType = String(read("action_type", eventType)).trim() || eventType;
  const turnResource = String(read("turn_resource", getActionResource(actionType))).trim() || "none";
  const modifier = safeNumber(read("modifier", 0), 0);
  const dice = formatDiceWithModifier(read("dice", "d20"), modifier);
  const damage = Math.max(0, safeNumber(read("damage", 0), 0));
  const targetName = optionLabel("target_entry_id");
  const actorName = optionLabel("actor_entry_id");
  const targetAc = Math.max(0, safeNumber(optionData("target_entry_id", "ac", 0), 0));
  const targetHp = Math.max(0, safeNumber(optionData("target_entry_id", "hp", 0), 0));
  const actorKind = String(optionData("actor_entry_id", "kind", "")).trim();
  const targetKind = String(optionData("target_entry_id", "kind", "")).trim();
  const spellBaseLevel = Math.max(0, safeNumber(read("spell_level", 0), 0));
  const spellCastLevel = spellBaseLevel > 0
    ? Math.max(spellBaseLevel, safeNumber(read("spell_cast_level", spellBaseLevel), spellBaseLevel))
    : 0;
  const upcastRule = {
    dice: String(read("spell_upcast_dice", "")).trim(),
    flat: Math.max(0, safeNumber(read("spell_upcast_flat", 0), 0)),
    targets: Math.max(0, safeNumber(read("spell_upcast_targets", 0), 0)),
    area: Math.max(0, safeNumber(read("spell_upcast_area", 0), 0)),
  };
  const baseDamageFormula = String(read("spell_base_damage_dice", read("damage_dice", ""))).trim();
  const upcastResult = applySpellUpcast(baseDamageFormula, spellBaseLevel, spellCastLevel, upcastRule);
  const baseAreaSize = Math.max(0, safeNumber(read("spell_base_area_size", read("spell_area_size", 0)), 0));
  const baseMaxTargets = Math.max(1, safeNumber(read("spell_base_max_targets", read("spell_max_targets", 1)), 1));
  const scaledAreaSize = baseAreaSize + (upcastResult.levels * upcastRule.area);
  const scaledMaxTargets = baseMaxTargets + (upcastResult.levels * upcastRule.targets);
  const actionId = createCombatActionId(actionType || eventType || "action");

  const extra = {
    action_type: actionType,
    attack_name: String(read("attack_name", "")).trim(),
    attack_bonus: safeNumber(read("attack_bonus", 0), 0),
    attack_range: String(read("attack_range", "")).trim(),
    attack_reach_ft: Math.max(0, safeNumber(read("attack_reach_ft", 0), 0)),
    attack_kind: String(read("attack_kind", "")).trim(),
    damage_dice: eventType === "spell" ? (upcastResult.formula || String(read("damage_dice", "")).trim()) : String(read("damage_dice", "")).trim(),
    damage_type: String(read("damage_type", "")).trim(),
    spell_id: String(read("spell_id", "")).trim(),
    spell_name: String(read("spell_name", "")).trim(),
    spell_level: spellBaseLevel,
    spell_cast_level: spellCastLevel,
    spell_slot_pool_id: String(optionData("spell_cast_level", "slotPoolId", "")).trim(),
    spell_slot_pool_type: String(optionData("spell_cast_level", "slotPoolType", "")).trim(),
    spell_slot_pool_label: String(optionData("spell_cast_level", "slotPoolLabel", "")).trim(),
    spell_slot_source_class_id: String(optionData("spell_cast_level", "slotSourceClassId", "")).trim(),
    spell_slot_remaining: optionData("spell_cast_level", "slotRemaining", "") === "" ? null : Math.max(0, safeNumber(optionData("spell_cast_level", "slotRemaining", 0), 0)),
    spell_slot_total: optionData("spell_cast_level", "slotTotal", "") === "" ? null : Math.max(0, safeNumber(optionData("spell_cast_level", "slotTotal", 0), 0)),
    spell_slot_tracked: optionData("spell_cast_level", "slotTracked", "1") !== "0",
    spellcasting_profile_id: String(read("spellcasting_profile_id", "")).trim(),
    spellcasting_class_id: String(read("spellcasting_class_id", "")).trim(),
    spellcasting_class_name: String(read("spellcasting_class_name", "")).trim(),
    spellcasting_ability: String(read("spellcasting_ability", "")).trim(),
    spell_upcast_levels: upcastResult.levels,
    spell_base_damage_dice: baseDamageFormula,
    spell_upcast_dice: upcastRule.dice,
    spell_upcast_flat: upcastRule.flat,
    spell_upcast_targets: upcastRule.targets,
    spell_upcast_area: upcastRule.area,
    spell_mode: String(read("spell_mode", "")).trim(),
    spell_effect: String(read("spell_effect", "")).trim(),
    spell_attack_bonus: safeNumber(read("spell_attack_bonus", 0), 0),
    spell_resource: String(read("spell_resource", "")).trim(),
    spell_range: String(read("spell_range", "")).trim(),
    spell_duration: String(read("spell_duration", "")).trim(),
    spell_activation: String(read("spell_activation", "")).trim(),
    spell_concentration: readBool(read("spell_concentration", "0"), false),
    spell_save_ability: normalizeAbilityKey(read("spell_save_ability", read("ability", "dex")), "dex"),
    spell_save_result: String(read("spell_save_result", "none")).trim() || "none",
    spell_area_shape: String(read("spell_area_shape", "single")).trim() || "single",
    spell_area_size: Math.max(0, scaledAreaSize),
    spell_max_targets: Math.max(1, scaledMaxTargets),
    save_roll_mode: String(read("save_roll_mode", "normal")).trim() || "normal",
    save_dc: safeNumber(read("save_dc", 0), 0),
    ability: String(read("ability", "")).trim(),
    ability_label: optionLabel("ability"),
    skill_name: String(read("skill_name", "")).trim(),
    effect_name: String(read("effect_name", "")).trim(),
    class_resource_id: String(read("class_resource_id", "")).trim(),
    class_resource_key: String(read("class_resource_key", "")).trim(),
    class_resource_label: String(read("class_resource_label", "")).trim(),
    class_resource_cost: Math.max(0, safeNumber(read("class_resource_cost", 0), 0)),
    class_resource_remaining: read("class_resource_remaining", "") === "" ? null : Math.max(0, safeNumber(read("class_resource_remaining", 0), 0)),
    class_resource_total: read("class_resource_total", "") === "" ? null : Math.max(0, safeNumber(read("class_resource_total", 0), 0)),
    class_resource_source_class_id: String(read("class_resource_source_class_id", "")).trim(),
    monster_action_id: String(read("monster_action_id", "")).trim(),
    monster_action_name: String(read("monster_action_name", "")).trim(),
    monster_action_kind: String(read("monster_action_kind", "")).trim(),
    monster_action_activation: String(read("monster_action_activation", "")).trim(),
    monster_action_section: String(read("monster_action_section", "")).trim(),
    monster_action_automation: String(read("monster_action_automation", "")).trim(),
    monster_action_description: String(read("monster_action_description", "")).trim(),
    monster_resource_id: String(read("monster_resource_id", "")).trim(),
    monster_resource_kind: String(read("monster_resource_kind", "")).trim(),
    monster_resource_label: String(read("monster_resource_label", "")).trim(),
    monster_resource_cost: Math.max(0, safeNumber(read("monster_resource_cost", 0), 0)),
    monster_resource_current: read("monster_resource_current", "") === "" ? null : Math.max(0, safeNumber(read("monster_resource_current", 0), 0)),
    monster_resource_max: read("monster_resource_max", "") === "" ? null : Math.max(0, safeNumber(read("monster_resource_max", 0), 0)),
    monster_damage_parts: readJson("monster_damage_parts", []),
    duration: String(read("duration", "")).trim(),
    movement_cost: Math.max(0, safeNumber(read("movement_cost", 0), 0)),
    movement_type: String(read("movement_type", "")).trim(),
    target_ac: targetAc,
    target_hp: targetHp,
    actor_kind: actorKind,
    target_kind: targetKind,
    target_save_modifier: safeNumber(optionData("target_entry_id", `save${normalizeAbilityKey(read("spell_save_ability", read("ability", "dex")), "dex").replace(/^./, (char) => char.toUpperCase())}`, 0), 0),
    target_con_save_modifier: safeNumber(optionData("target_entry_id", "saveCon", 0), 0),
    target_resistances: optionJson("target_entry_id", "resistances", []),
    target_immunities: optionJson("target_entry_id", "immunities", []),
    target_vulnerabilities: optionJson("target_entry_id", "vulnerabilities", []),
    target_concentrating: optionData("target_entry_id", "concentrating", "0") === "1",
  };

  const selectedTargets = Array.from(root.querySelectorAll("[data-combat-multi-target-checkbox]:checked")).map((input) => {
    const data = input.dataset || {};
    const jsonList = (key) => {
      try { const parsed = JSON.parse(data[key] || "[]"); return Array.isArray(parsed) ? parsed : []; } catch (_error) { return []; }
    };
    const ability = normalizeAbilityKey(read("spell_save_ability", read("ability", "dex")), "dex");
    const saveKey = `targetSave${ability.replace(/^./, (char) => char.toUpperCase())}`;
    return {
      entry_id: String(input.value || "").trim(),
      name: String(data.targetName || "Цель"),
      ac: Math.max(0, safeNumber(data.targetAc, 0)),
      save_modifier: safeNumber(data[saveKey], 0),
      con_save_modifier: safeNumber(data.targetSaveCon, 0),
      resistances: jsonList("targetResistances"),
      immunities: jsonList("targetImmunities"),
      vulnerabilities: jsonList("targetVulnerabilities"),
      concentrating: data.targetConcentrating === "1",
    };
  }).filter((item) => item.entry_id);


  const sequenceCount = Math.max(1, Math.min(6, safeNumber(read("attack_count", 1), 1)));
  const attackSequence = Array.from(root.querySelectorAll("[data-combat-attack-sequence-row]"))
    .slice(0, sequenceCount)
    .map((row, index) => {
      const attackSelect = row.querySelector('[data-combat-sequence-field="attack_id"]');
      const targetSelect = row.querySelector('[data-combat-sequence-field="target_entry_id"]');
      const attackOption = attackSelect?.options?.[attackSelect.selectedIndex];
      const targetOption = targetSelect?.options?.[targetSelect.selectedIndex];
      const parseList = (key) => {
        try { const parsed = JSON.parse(targetOption?.dataset?.[key] || "[]"); return Array.isArray(parsed) ? parsed : []; } catch (_error) { return []; }
      };
      return {
        index,
        attack_id: String(attackSelect?.value || attackOption?.value || "").trim(),
        attack_name: String(attackOption?.dataset?.attackName || attackOption?.textContent || read("attack_name", "Атака")).split(" • ")[0].trim(),
        attack_bonus: safeNumber(attackOption?.dataset?.attackBonus, safeNumber(read("attack_bonus", 0), 0)),
        damage_dice: String(attackOption?.dataset?.damageDice || read("damage_dice", "")).trim(),
        damage_type: String(attackOption?.dataset?.damageType || read("damage_type", "")).trim(),
        monster_damage_parts: (() => { try { const parsed = JSON.parse(attackOption?.dataset?.damageParts || "[]"); return Array.isArray(parsed) ? parsed : []; } catch (_error) { return []; } })(),
        attack_range: String(attackOption?.dataset?.attackRange || read("attack_range", "")).trim(),
        attack_reach_ft: Math.max(0, safeNumber(attackOption?.dataset?.attackReach, safeNumber(read("attack_reach_ft", 0), 0))),
        attack_kind: String(attackOption?.dataset?.attackType || read("attack_kind", "")).trim(),
        target_entry_id: String(targetSelect?.value || "").trim(),
        target_name: String(targetOption?.dataset?.targetName || targetOption?.textContent || "Цель").split(" • ")[0].trim(),
        target_ac: Math.max(0, safeNumber(targetOption?.dataset?.targetAc, 0)),
        target_con_save_modifier: safeNumber(targetOption?.dataset?.saveCon, 0),
        target_resistances: parseList("resistances"),
        target_immunities: parseList("immunities"),
        target_vulnerabilities: parseList("vulnerabilities"),
        target_concentrating: targetOption?.dataset?.concentrating === "1",
      };
    })
    .filter((item) => item.target_entry_id || item.attack_name);

  return {
    action_id: actionId,
    entry_id: String(read("actor_entry_id", "")).trim() || null,
    actor_name: actorName || null,
    target_entry_id: String(read("target_entry_id", "")).trim() || null,
    target_name: targetName || null,
    target_entry_ids: selectedTargets.map((item) => item.entry_id),
    target_names: selectedTargets.map((item) => item.name),
    multi_targets: selectedTargets,
    attack_count: sequenceCount,
    attack_sequence: attackSequence,
    event_type: eventType,
    turn_resource: turnResource,
    dice,
    modifier,
    damage,
    movement_cost: extra.movement_cost || 0,
    reason: buildActionReason({ eventType, actionType, baseReason: String(read("reason", "")).trim(), targetName, actorName, extra, damage }),
    ...extra,
  };
}

function setRollField(root, field, value, options = {}) {
  const input = root.querySelector(`[data-combat-roll-field="${field}"]`);
  if (!input) return false;

  const nextValue = value === null || value === undefined ? "" : String(value);
  const currentValue = input.value === null || input.value === undefined ? "" : String(input.value);

  // Не генерируем change, если поле уже содержит это значение. Иначе event_type
  // вызывает updateComposerMode(), который снова меняет event_type и зацикливает DOM-события.
  if (currentValue === nextValue) return false;

  input.value = nextValue;
  if (options.emit !== false) {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return true;
}

function getDelta(root, entryId) {
  const input = Array.from(root.querySelectorAll("[data-combat-delta-entry]")).find((item) =>
    String(item.dataset.combatDeltaEntry || "") === String(entryId || "")
  );
  return Math.max(1, safeNumber(input?.value, 1));
}

function invoke(callbacks, name, payload) {
  const fn = callbacks && typeof callbacks[name] === "function" ? callbacks[name] : null;
  if (!fn) return;
  Promise.resolve(fn(payload)).catch((error) => {
    console.error(`Combat callback failed: ${name}`, error);
  });
}

async function invokeAsync(callbacks, name, payload) {
  const fn = callbacks && typeof callbacks[name] === "function" ? callbacks[name] : null;
  if (!fn) return { ok: true, skipped: true };
  try {
    return await fn(payload);
  } catch (error) {
    console.error(`Combat callback failed: ${name}`, error);
    return { ok: false, reason: "callback_failed", error };
  }
}


function syncResourcePickerState(root, resourceKey = "action") {
  const key = String(resourceKey || "action").trim() || "action";
  root.querySelectorAll("[data-combat-resource-key]").forEach((tab) => {
    const active = String(tab.dataset.combatResourceKey || "") === key;
    tab.classList.toggle("is-active", active);
    if (!tab.dataset.turnPanel) tab.setAttribute("aria-selected", active ? "true" : "false");
  });

  root.querySelectorAll("[data-combat-resource-actions]").forEach((group) => {
    // GM-инструменты живут в отдельном drawer и не участвуют в табах экономики хода.
    if (group.classList.contains("combat-ref-gm-tools")) return;
    group.hidden = String(group.dataset.combatResourceActions || "") !== key;
  });

  const region = root.querySelector('[data-combat-region="actions"]');
  if (region && key !== "none") region.dataset.combatSelectedResource = key;
}

function isResourceReadyInPicker(root, resourceKey) {
  const key = String(resourceKey || "none");
  if (key === "none") return true;
  const tab = root.querySelector(`[data-combat-resource-key="${key}"]`);
  return !tab || String(tab.dataset.combatResourceReady || "1") !== "0";
}

function syncActionCardState(root, modeValue) {
  const mode = getActionPreset(modeValue).key || String(modeValue || "attack");
  const composer = root.querySelector("[data-combat-composer]");
  const selectedResource = String(composer?.querySelector('[data-combat-roll-field="turn_resource"]')?.value || getActionPreset(mode).resource || "action");
  const selectedChoice = String(composer?.dataset.selectedActionChoice || "");
  const preset = getActionPreset(mode);
  const resource = getTurnResourceMeta(selectedResource);

  root.querySelectorAll('[data-combat-action="action-template"]').forEach((card) => {
    const cardMode = String(card.dataset.combatTemplateAction || card.dataset.combatTemplateEvent || "roll");
    const cardResource = String(card.dataset.combatTemplateResource || getActionResource(cardMode));
    const cardChoice = String(card.dataset.combatTemplateLabel || card.dataset.combatTemplateReason || card.textContent || "").trim();
    const active = cardMode === mode && cardResource === selectedResource && (!selectedChoice || cardChoice === selectedChoice);
    card.classList.toggle("is-active", active);
    card.setAttribute("aria-pressed", active ? "true" : "false");
  });

  const region = root.querySelector('[data-combat-region="actions"]');
  if (region) region.dataset.combatSelectedAction = mode;
  if (selectedResource !== "none") syncResourcePickerState(root, selectedResource);

  const live = root.querySelector("[data-combat-action-live]");
  if (live) live.textContent = `Выбрано: ${preset.label || ACTION_MODE_COPY[mode]?.title || "Действие"} • ${resource.label.toLowerCase()}. Настрой параметры в карточке выполнения.`;
}

function setComposerAwaitingAction(root, resourceKey = "action") {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer) return;
  const resource = getTurnResourceMeta(resourceKey);
  composer.classList.add("is-awaiting-action");
  delete composer.dataset.selectedActionChoice;

  const label = composer.querySelector("[data-combat-composer-resource-label]");
  if (label) label.textContent = resource.label;

  const awaiting = composer.querySelector("[data-combat-composer-awaiting]");
  if (awaiting) {
    const movementText = resourceKey === "movement"
      ? "Используй отдельную панель движения: там есть маршрут, стоимость, сетка, коллизии и подтверждение."
      : `Выбран ресурс «${resource.label}». Теперь выбери доступное действие выше.`;
    awaiting.innerHTML = `<strong>${escapeHtml(resource.label)}</strong><span>${escapeHtml(movementText)}</span>`;
  }

  root.querySelectorAll('[data-combat-action="action-template"]').forEach((card) => {
    card.classList.remove("is-active");
    card.setAttribute("aria-pressed", "false");
  });

  const live = root.querySelector("[data-combat-action-live]");
  if (live) live.textContent = resourceKey === "movement"
    ? "Движение выбрано. Открой панель движения и укажи маршрут."
    : `${resource.label}: выбери конкретное действие.`;
}

function focusExternalMovementPanel(root) {
  const panel = document.querySelector(".master-runtime-movement-panel");
  const live = root.querySelector("[data-combat-action-live]");
  if (!panel) {
    if (live) live.textContent = "Панель движения не найдена. Открой правую колонку Master Room.";
    return;
  }
  const drawer = panel.closest("details");
  if (drawer) drawer.open = true;
  panel.classList.remove("is-combat-focus-flash");
  void panel.offsetWidth;
  panel.classList.add("is-combat-focus-flash");
  panel.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  window.setTimeout(() => panel.classList.remove("is-combat-focus-flash"), 1300);
  if (live) live.textContent = "Панель движения открыта: наведи на маршрут, проверь стоимость и подтверди перемещение.";
}


function updateComposerMode(root, modeValue, options = {}) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || composer.dataset.updatingComposerMode === "1") return;
  composer.dataset.updatingComposerMode = "1";
  try {
    const mode = getActionPreset(modeValue).key || String(modeValue || "roll");
    const preset = getActionPreset(mode);
    const modeCopy = ACTION_MODE_COPY[mode] || ACTION_MODE_COPY.roll;
    const explicitResource = String(options.resource || "").trim();
    const selectedResource = explicitResource || String(composer.querySelector('[data-combat-roll-field="turn_resource"]')?.value || preset.resource || "none");

    setRollField(composer, "action_type", mode, { emit: false });
    setRollField(composer, "turn_resource", selectedResource, { emit: false });
    if (preset.eventType) setRollField(composer, "event_type", preset.eventType, { emit: false });

    composer.querySelectorAll("[data-combat-action-mode]").forEach((panel) => {
      panel.hidden = String(panel.dataset.combatActionMode || "") !== mode;
    });

    const summary = composer.querySelector("[data-combat-action-summary]");
    if (summary) summary.innerHTML = `<strong>${escapeHtml(modeCopy.title)}</strong><span>${escapeHtml(modeCopy.hint)}</span>`;
    const resourceLabel = composer.querySelector("[data-combat-composer-resource-label]");
    if (resourceLabel) resourceLabel.textContent = getTurnResourceMeta(selectedResource).label;

    const diceModes = ["attack", "spell", "save", "check", "roll"];
    const damageModes = ["attack", "spell", "damage", "heal"];
    const diceControl = composer.querySelector("[data-combat-dice-control]");
    const modControl = composer.querySelector("[data-combat-mod-control]");
    const damageControl = composer.querySelector("[data-combat-damage-control]");
    const quickDice = composer.querySelector("[data-combat-quick-dice]");
    if (diceControl) diceControl.hidden = !diceModes.includes(mode);
    if (modControl) modControl.hidden = !diceModes.includes(mode);
    if (damageControl) damageControl.hidden = !damageModes.includes(mode);
    if (quickDice) quickDice.hidden = !diceModes.includes(mode);

    const submit = composer.querySelector("[data-combat-submit-label]");
    if (submit) {
      const labels = { attack: "Выполнить атаку", spell: "Наложить заклинание", damage: "Применить урон", heal: "Применить лечение", movement: "Записать движение", save: "Сделать спасбросок", check: "Сделать проверку", effect: "Применить эффект", note: "Записать заметку" };
      submit.textContent = labels[mode] || "Выполнить действие";
    }

    syncActionCardState(root, mode);
    composer.dataset.activeActionMode = mode;
  } finally {
    delete composer.dataset.updatingComposerMode;
  }
}

function createCombatActionId(prefix = "action") {
  const safePrefix = String(prefix || "action").replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "") || "action";
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${safePrefix}:${crypto.randomUUID()}`;
  }
  return `${safePrefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}

function ensureCombatActionId(payload = {}, prefix = "action") {
  return displayText(payload.action_id, "") || createCombatActionId(prefix);
}

function createCombatResultId(actionId, index = 0, prefix = "result") {
  return `${displayText(actionId, createCombatActionId("action"))}:${prefix}:${Math.max(0, safeNumber(index, 0))}`;
}

function rollOneDie(sides = 20) {
  const normalized = Math.max(2, safeNumber(sides, 20));
  return Math.floor(Math.random() * normalized) + 1;
}

function rollDiceExpression(expression = "d20", options = {}) {
  const text = String(expression || "d20").trim().toLowerCase().replace(/\s+/g, "");
  const match = text.match(/^(\d*)d(\d+)(?:([+−-])(\d+))?$/);
  if (!match) {
    const fallback = rollOneDie(20);
    return { dice: text || "d20", rolls: [fallback], modifier: 0, total: fallback, valid: false };
  }
  const count = Math.max(1, Math.min(20, safeNumber(match[1] || 1, 1)));
  const sides = Math.max(2, safeNumber(match[2], 20));
  const sign = match[3] === "-" || match[3] === "−" ? -1 : 1;
  const modifier = match[4] ? sign * safeNumber(match[4], 0) : 0;
  const multiplier = options.critical ? 2 : 1;
  const rolls = Array.from({ length: count * multiplier }, () => rollOneDie(sides));
  return {
    dice: text,
    rolls,
    modifier,
    total: rolls.reduce((sum, value) => sum + value, 0) + modifier,
    valid: true,
    critical: Boolean(options.critical),
  };
}

function formatRollParts(result) {
  if (!result) return "—";
  const rolls = safeArray(result.rolls).join(" + ") || "0";
  const modifier = safeNumber(result.modifier, 0);
  return `${rolls}${modifier ? ` ${modifier > 0 ? "+" : "-"} ${Math.abs(modifier)}` : ""} = ${safeNumber(result.total, 0)}`;
}

function confirmCombatAction(message) {
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm(message);
}

function resolveAttackPayload(payload = {}) {
  const actionId = ensureCombatActionId(payload, payload.action_type || payload.event_type || "attack");
  const resultIndex = Math.max(0, safeNumber(payload.result_index ?? payload.sequence_index, 0));
  const resultId = displayText(payload.result_id || payload.hit_id, "") || createCombatResultId(actionId, resultIndex, "hit");
  const attackBonus = safeNumber(payload.attack_bonus, 0);
  const targetAc = Math.max(0, safeNumber(payload.target_ac, 0));
  const attackMode = ["advantage", "disadvantage"].includes(String(payload.attack_roll_mode || ""))
    ? String(payload.attack_roll_mode)
    : "normal";
  const attackRoll = rollD20WithMode(attackMode);
  const natural = safeNumber(attackRoll.natural, 0);
  const attackTotal = natural + attackBonus;
  const naturalMiss = natural === 1;
  const naturalCrit = natural === 20;
  const hasTargetAc = targetAc > 0;
  const hit = !naturalMiss && (naturalCrit || !hasTargetAc || attackTotal >= targetAc);
  const damageRoll = hit && payload.damage_dice ? rollDiceExpression(payload.damage_dice, { critical: naturalCrit }) : null;
  const rawDamageTotal = damageRoll ? Math.max(0, safeNumber(damageRoll.total, 0)) : Math.max(0, safeNumber(payload.damage, 0));
  const damageTraits = applyDamageTraits(rawDamageTotal, payload.damage_type, {
    resistances: payload.target_resistances,
    immunities: payload.target_immunities,
    vulnerabilities: payload.target_vulnerabilities,
  });
  const damageTotal = hit ? damageTraits.total : 0;
  const attackName = displayText(payload.attack_name || payload.reason || "Атака", "Атака");
  const targetText = displayText(payload.target_name, "цель");
  const actorText = displayText(payload.actor_name, "Участник");
  const damageType = displayText(payload.damage_type, "");
  const acText = hasTargetAc ? `КД ${targetAc}` : "КД не задан";
  const outcome = naturalMiss ? "автопромах" : naturalCrit ? "критическое попадание" : hit ? "попадание" : "промах";
  const traitText = damageTraits.reason ? ` → ${damageTotal} (${damageTraits.reason})` : "";
  const damageText = hit && damageRoll
    ? `; урон ${formatRollParts(damageRoll)}${traitText}${damageType ? ` ${damageType}` : ""}${naturalCrit ? " (крит: кости удвоены)" : ""}`
    : hit && rawDamageTotal
      ? `; урон ${rawDamageTotal}${traitText}${damageType ? ` ${damageType}` : ""}`
      : "";
  const attackModeText = attackMode === "advantage" ? " с преимуществом" : attackMode === "disadvantage" ? " с помехой" : "";
  const attackRollText = safeArray(attackRoll.rolls).join(" / ") || String(natural);
  const sceneText = payload.scene_targeting_summary ? `; сцена: ${payload.scene_targeting_summary}` : payload.scene_targeting_warning ? `; сцена: ${payload.scene_targeting_warning}` : "";
  const reason = `${actorText}: ${attackName} → ${targetText}; d20${attackModeText} ${attackRollText}${attackBonus ? ` ${attackBonus > 0 ? "+" : "-"} ${Math.abs(attackBonus)}` : ""} = ${attackTotal} против ${acText}: ${outcome}${damageText}${sceneText}`;

  return {
    ...payload,
    action_id: actionId,
    result_id: resultId,
    hit_id: resultId,
    result_index: resultIndex,
    event_type: "attack",
    dice: `d20${attackBonus ? `${attackBonus > 0 ? "+" : ""}${attackBonus}` : ""}`,
    modifier: attackBonus,
    attack_roll: attackRoll,
    attack_roll_mode: attackMode,
    attack_total: attackTotal,
    natural_roll: natural,
    target_ac: targetAc,
    hit,
    critical: naturalCrit,
    outcome,
    damage_roll: damageRoll,
    full_damage: rawDamageTotal,
    damage: damageTotal,
    damage_type: damageType,
    damage_adjustment: damageTraits.reason,
    concentration_check: resolveConcentrationAfterDamage(payload, damageTotal),
    reason,
  };
}

export function findOpportunityAttack(combat, owner, mover, destination) {
  const targetAfterStep = { ...mover, scene_state: { ...mover.scene_state, ...destination } };
  const after = measureCombatDistance(owner, targetAfterStep, combat.scene).distanceFt;
  for (const [index, raw] of safeArray(owner.attacks).entries()) {
    const attack = normalizeAttackOption(raw, index);
    const kind = raw?.attack_kind || attack.attack_type;
    const reach = attack.reach_ft || 5;
    const hasDamage = Boolean(attack.damage_dice || attack.damage_parts.some((part) => part.dice || part.average));
    if (!hasDamage || !/melee|рукопаш|ближн/i.test(kind) || after <= reach) continue;
    const check = evaluateCombatTargeting({
      scene: combat.scene, entries: combat.entries, actor: owner, target: mover,
      attack: { attack_type: "melee", reach_ft: reach, requires_sight: true, requires_line_of_effect: true },
    });
    if (check.legal && check.lineOfSight?.available && check.measurement?.distanceFt <= reach) return { attack, check };
  }
  return null;
}

export function rollOpportunityAttack(owner, mover, { attack, check }) {
  return resolveMonsterAttackPayload({
    entry_id: owner.entry_id, actor_name: owner.name,
    target_entry_id: mover.entry_id, target_name: mover.name,
    action_type: "attack", event_type: "attack", turn_resource: "reaction",
    attack_name: `Атака по возможности · ${attack.name}`,
    attack_bonus: attack.attack_bonus,
    attack_roll_mode: check.advantageState,
    target_ac: mover.ac + check.targetAcBonus,
    damage_dice: attack.damage_dice,
    damage: attack.damage_parts[0]?.average || 0,
    damage_type: attack.damage_type,
    monster_damage_parts: attack.damage_parts,
    target_resistances: mover.resistances,
    target_immunities: mover.immunities,
    target_vulnerabilities: mover.vulnerabilities,
    target_concentrating: Boolean(mover.concentration),
    target_con_save_modifier: getEntrySaveModifier(mover, "con"),
    confirmed: true, skip_roll: true,
  });
}

function resolveMonsterAttackPayload(payload = {}) {
  const parts = safeArray(payload.monster_damage_parts).filter((part) => part && (part.dice || part.average || part.type));
  if (parts.length <= 1) return resolveAttackPayload(payload);
  const primary = parts[0] || {};
  const base = resolveAttackPayload({
    ...payload,
    damage_dice: primary.dice || payload.damage_dice,
    damage_type: primary.type || payload.damage_type,
  });
  if (!base.hit) return { ...base, damage_parts_results: [], monster_damage_parts: parts };
  const results = parts.map((part, index) => {
    const roll = part.dice ? rollDiceExpression(part.dice, { critical: base.critical }) : null;
    const raw = roll ? Math.max(0, safeNumber(roll.total, 0)) : Math.max(0, safeNumber(part.average, 0));
    const adjusted = applyDamageTraits(raw, part.type, {
      resistances: payload.target_resistances,
      immunities: payload.target_immunities,
      vulnerabilities: payload.target_vulnerabilities,
    });
    return {
      index,
      dice: part.dice || "",
      average: part.average || 0,
      type: part.type || "",
      roll,
      raw_damage: raw,
      damage: adjusted.total,
      adjustment: adjusted.reason,
    };
  });
  const fullDamage = results.reduce((sum, part) => sum + part.raw_damage, 0);
  const damage = results.reduce((sum, part) => sum + part.damage, 0);
  const detail = results.map((part) => `${part.dice || part.average || 0}${part.type ? ` ${part.type}` : ""} = ${part.damage}${part.adjustment ? ` (${part.adjustment})` : ""}`).join(" + ");
  return {
    ...base,
    full_damage: fullDamage,
    damage,
    damage_type: [...new Set(results.map((part) => part.type).filter(Boolean))].join(", "),
    damage_roll: null,
    damage_parts_results: results,
    monster_damage_parts: parts,
    concentration_check: resolveConcentrationAfterDamage(payload, damage),
    reason: `${base.reason.split("; урон")[0]}; урон по частям: ${detail}; всего ${damage}`,
  };
}


function resolveSpellAttackPayload(payload = {}) {
  const mode = String(payload.spell_mode || "").trim().toLowerCase();
  if (mode !== "attack") return payload;
  const spellName = displayText(payload.spell_name || payload.reason || "Заклинание", "Заклинание");
  const resolved = resolveAttackPayload({
    ...payload,
    event_type: "spell",
    action_type: "spell",
    attack_name: spellName,
    attack_bonus: safeNumber(payload.spell_attack_bonus ?? payload.attack_bonus, 0),
    damage_dice: payload.damage_dice || parseAttackFromText(payload.spell_effect || "", spellName).damage_dice || "",
    damage_type: payload.damage_type || normalizeDamageType(payload.spell_effect || ""),
  });
  // Базовый резолвер атаки помечает результат как attack. Для заклинательной
  // атаки возвращаем spell, иначе подтверждение и журнал называют её оружейной атакой.
  return { ...resolved, event_type: "spell", action_type: "spell", attack_name: spellName };
}


function rollD20WithMode(modeValue = "normal") {
  const mode = String(modeValue || "normal").toLowerCase();
  const first = rollOneDie(20);
  if (!['advantage', 'disadvantage'].includes(mode)) return { mode: 'normal', rolls: [first], natural: first };
  const second = rollOneDie(20);
  const natural = mode === 'advantage' ? Math.max(first, second) : Math.min(first, second);
  return { mode, rolls: [first, second], natural };
}

function resolveConcentrationAfterDamage(payload, damage) {
  if (!payload.target_concentrating || damage <= 0) return null;
  const dc = Math.max(10, Math.floor(damage / 2));
  const modifier = safeNumber(payload.target_con_save_modifier ?? payload.target_save_modifier, 0);
  const roll = rollD20WithMode('normal');
  const total = roll.natural + modifier;
  return {
    required: true,
    dc,
    modifier,
    rolls: roll.rolls,
    natural: roll.natural,
    total,
    success: total >= dc,
  };
}

function resolveSpellSavePayload(payload = {}) {
  const actionId = ensureCombatActionId(payload, "spell");
  const resultIndex = Math.max(0, safeNumber(payload.result_index, 0));
  const resultId = displayText(payload.result_id, "") || createCombatResultId(actionId, resultIndex, "target");
  const dc = Math.max(0, safeNumber(payload.save_dc, 0));
  const ability = normalizeAbilityKey(payload.spell_save_ability || payload.ability, 'dex');
  const modifier = safeNumber(payload.target_save_modifier, 0);
  const saveRoll = rollD20WithMode(payload.save_roll_mode || 'normal');
  const saveTotal = saveRoll.natural + modifier;
  const success = dc > 0 ? saveTotal >= dc : false;
  const hasSharedDamage = payload.full_damage_override !== undefined && payload.full_damage_override !== null;
  const rawDamage = hasSharedDamage ? null : payload.damage_dice
    ? rollDiceExpression(payload.damage_dice)
    : null;
  const fullDamage = hasSharedDamage
    ? Math.max(0, safeNumber(payload.full_damage_override, 0))
    : rawDamage ? Math.max(0, safeNumber(rawDamage.total, 0)) : Math.max(0, safeNumber(payload.damage, 0));
  const successRule = ['half', 'none', 'full'].includes(payload.spell_save_result) ? payload.spell_save_result : 'none';
  const afterSave = success
    ? successRule === 'half'
      ? Math.floor(fullDamage / 2)
      : successRule === 'full'
        ? fullDamage
        : 0
    : fullDamage;
  const damageTraits = applyDamageTraits(afterSave, payload.damage_type, {
    resistances: payload.target_resistances,
    immunities: payload.target_immunities,
    vulnerabilities: payload.target_vulnerabilities,
  });
  const finalDamage = damageTraits.total;
  const spellName = displayText(payload.spell_name || payload.reason, 'Заклинание');
  const actor = displayText(payload.actor_name, 'Участник');
  const target = displayText(payload.target_name, 'цель');
  const modeText = saveRoll.mode === 'advantage' ? ' с преимуществом' : saveRoll.mode === 'disadvantage' ? ' с помехой' : '';
  const rollsText = saveRoll.rolls.join(' / ');
  const successText = success ? 'успех' : 'провал';
  const damageRollText = payload.shared_damage_text || (rawDamage ? formatRollParts(rawDamage) : String(fullDamage || 0));
  const saveDamageText = fullDamage > 0
    ? `; урон ${damageRollText}${success ? successRule === 'half' ? ` → половина ${afterSave}` : successRule === 'none' ? ' → 0' : ` → ${afterSave}` : ''}${damageTraits.reason ? ` → ${finalDamage} (${damageTraits.reason})` : ''}${payload.damage_type ? ` ${payload.damage_type}` : ''}`
    : '';
  const sceneText = payload.scene_targeting_summary ? `; сцена: ${payload.scene_targeting_summary}` : payload.scene_targeting_warning ? `; сцена: ${payload.scene_targeting_warning}` : "";
  const reason = `${actor}: ${spellName} → ${target}; спасбросок ${getAbilityLabel(ability)}${modeText}: d20 ${rollsText}${modifier ? ` ${modifier > 0 ? '+' : '-'} ${Math.abs(modifier)}` : ''} = ${saveTotal} против Сл ${dc}: ${successText}${saveDamageText}${sceneText}`;
  const concentrationCheck = resolveConcentrationAfterDamage({
    ...payload,
    target_con_save_modifier: safeNumber(payload.target_con_save_modifier ?? (ability === 'con' ? modifier : 0), 0),
  }, finalDamage);
  return {
    ...payload,
    action_id: actionId,
    result_id: resultId,
    result_index: resultIndex,
    affected: !success,
    event_type: 'spell',
    action_type: 'spell',
    spell_mode: 'save',
    save_ability: ability,
    save_modifier: modifier,
    save_roll: saveRoll,
    save_total: saveTotal,
    save_success: success,
    outcome: success ? 'успешный спасбросок' : 'провал спасброска',
    roll_total: saveTotal,
    modifier,
    dice: `d20${modifier ? `${modifier > 0 ? '+' : ''}${modifier}` : ''}`,
    full_damage: fullDamage,
    damage_before_traits: afterSave,
    damage_roll: rawDamage,
    damage_formula: payload.damage_dice || "",
    damage: finalDamage,
    damage_adjustment: damageTraits.reason,
    concentration_check: concentrationCheck,
    reason,
  };
}


function normalizePayloadTarget(target = {}, payload = {}) {
  return {
    ...payload,
    target_entry_id: target.entry_id,
    target_name: target.name,
    target_ac: target.ac,
    target_save_modifier: target.save_modifier,
    target_con_save_modifier: target.con_save_modifier,
    target_resistances: target.resistances,
    target_immunities: target.immunities,
    target_vulnerabilities: target.vulnerabilities,
    target_concentrating: target.concentrating,
    attack_roll_mode: target.attack_roll_mode || payload.attack_roll_mode || "normal",
    scene_targeting: target.scene_targeting || payload.scene_targeting || null,
    scene_targeting_summary: target.scene_targeting_summary || payload.scene_targeting_summary || "",
    scene_explanations: target.scene_explanations || payload.scene_explanations || [],
  };
}

function resolveSpellSaveMultiPayload(payload = {}) {
  const targets = safeArray(payload.multi_targets).slice(0, Math.max(1, safeNumber(payload.spell_max_targets, 99)));
  const sharedRoll = payload.damage_dice ? rollDiceExpression(payload.damage_dice) : null;
  const sharedDamage = sharedRoll ? Math.max(0, safeNumber(sharedRoll.total, 0)) : Math.max(0, safeNumber(payload.damage, 0));
  const sharedText = sharedRoll ? formatRollParts(sharedRoll) : String(sharedDamage || 0);
  const actionId = ensureCombatActionId(payload, "spell");
  const results = targets.map((target, index) => resolveSpellSavePayload({
    ...normalizePayloadTarget(target, { ...payload, action_id: actionId }),
    result_index: index,
    full_damage_override: sharedDamage,
    shared_damage_text: sharedText,
  }));
  const actor = displayText(payload.actor_name, "Участник");
  const spellName = displayText(payload.spell_name || payload.reason, "Заклинание");
  const compact = results.map((result) => `${result.target_name}: ${result.save_success ? "успех" : "провал"}${result.damage > 0 ? `, ${result.damage} урона` : ", без урона"}`).join("; ");
  return {
    ...payload,
    action_id: actionId,
    event_type: "spell",
    action_type: "spell",
    target_entry_id: results[0]?.target_entry_id || payload.target_entry_id,
    target_name: results.map((item) => item.target_name).join(", "),
    target_results: results,
    full_damage: sharedDamage,
    damage_roll: sharedRoll,
    damage_formula: payload.damage_dice || "",
    damage: results.reduce((sum, item) => sum + Math.max(0, safeNumber(item.damage, 0)), 0),
    outcome: `${results.filter((item) => !item.save_success).length} провалили, ${results.filter((item) => item.save_success).length} спаслись`,
    reason: `${actor}: ${spellName}; область ${payload.spell_area_shape || "radius"}${payload.spell_area_size ? ` ${payload.spell_area_size} фт.` : ""}; общий бросок урона ${sharedText}; ${compact}`,
    skip_roll: true,
  };
}

function invokeResolvedSpellSaveMulti(callbacks, payload) {
  const resolved = resolveSpellSaveMultiPayload(payload);
  if (!resolved.target_results.length) {
    window.alert("Выбери хотя бы одну цель для области заклинания.");
    return;
  }
  const lines = resolved.target_results.map((item) => `${item.target_name}: ${item.save_success ? "успех" : "провал"}${item.damage ? ` → ${item.damage} урона` : " → 0"}`);
  if (!confirmCombatAction(`Подтвердить заклинание по ${resolved.target_results.length} целям?\n\n${resolved.spell_name || "Заклинание"}\n${lines.join("\n")}`)) return;

  if (resolved.turn_resource && resolved.turn_resource !== "none" && resolved.entry_id) {
    invoke(callbacks, "onSpendTurnResource", { entryId: resolved.entry_id, resource: resolved.turn_resource, actionType: "spell", amount: 1 });
  }
  resolved.target_results.forEach((item) => {
    if (item.target_entry_id && item.damage > 0) invoke(callbacks, "onDamage", { entryId: item.target_entry_id, delta: item.damage, damageType: item.damage_type, actionId: item.action_id, resultId: item.result_id });
    if (item.concentration_check) invoke(callbacks, "onConcentrationCheck", { entryId: item.target_entry_id, ...item.concentration_check, source: "damage", damage: item.damage });
  });
  invoke(callbacks, "onRoll", {
    ...resolved,
    summary: resolved.reason,
    description: resolved.reason,
    confirmed: true,
    skip_confirm: true,
    skip_roll: true,
  });
}

function invokeResolvedMultiSpellAttack(callbacks, payload) {
  const targets = safeArray(payload.multi_targets).slice(0, Math.max(1, safeNumber(payload.spell_max_targets, 99)));
  const actionId = ensureCombatActionId(payload, "spell");
  const results = targets.map((target, index) => resolveSpellAttackPayload({
    ...normalizePayloadTarget(target, { ...payload, action_id: actionId }),
    result_index: index,
  }));
  if (!results.length) {
    window.alert("Выбери хотя бы одну цель.");
    return;
  }
  const lines = results.map((item) => `${item.target_name}: ${item.hit ? item.critical ? "крит" : "попадание" : "промах"}${item.damage ? ` → ${item.damage} урона` : ""}`);
  if (!confirmCombatAction(`Подтвердить атаки заклинанием по ${results.length} целям?\n\n${lines.join("\n")}`)) return;
  if (payload.turn_resource && payload.turn_resource !== "none" && payload.entry_id) invoke(callbacks, "onSpendTurnResource", { entryId: payload.entry_id, resource: payload.turn_resource, actionType: "spell", amount: 1 });
  results.forEach((item) => {
    if (item.hit && item.target_entry_id && item.damage > 0) invoke(callbacks, "onDamage", { entryId: item.target_entry_id, delta: item.damage, damageType: item.damage_type, actionId: item.action_id, resultId: item.result_id });
    if (item.concentration_check) invoke(callbacks, "onConcentrationCheck", { entryId: item.target_entry_id, ...item.concentration_check, source: "damage", damage: item.damage });
  });
  const reason = `${payload.actor_name || "Участник"}: ${payload.spell_name || "Заклинание"}; ${lines.join("; ")}`;
  invoke(callbacks, "onRoll", {
    ...payload,
    action_id: actionId,
    event_type: "spell",
    action_type: "spell",
    target_entry_id: results[0]?.target_entry_id || null,
    target_name: results.map((item) => item.target_name).join(", "),
    target_results: results,
    damage: results.reduce((sum, item) => sum + Math.max(0, safeNumber(item.damage, 0)), 0),
    outcome: `${results.filter((item) => item.hit).length}/${results.length} попаданий`,
    reason,
    summary: reason,
    description: reason,
    confirmed: true,
    skip_confirm: true,
    skip_roll: true,
  });
}

function invokeResolvedSpellSave(callbacks, payload) {
  const resolved = resolveSpellSavePayload(payload);
  const concentrationText = resolved.concentration_check
    ? `\nКонцентрация цели: ${resolved.concentration_check.total} против Сл ${resolved.concentration_check.dc} — ${resolved.concentration_check.success ? 'сохранена' : 'сорвана'}`
    : '';
  if (!confirmCombatAction(`Подтвердить заклинание со спасброском?\n\n${resolved.reason}${concentrationText}`)) return;

  if (resolved.turn_resource && resolved.turn_resource !== 'none' && resolved.entry_id) {
    invoke(callbacks, 'onSpendTurnResource', {
      entryId: resolved.entry_id,
      resource: resolved.turn_resource,
      actionType: 'spell',
      amount: 1,
    });
  }
  if (resolved.target_entry_id && resolved.damage > 0) {
    invoke(callbacks, 'onDamage', { entryId: resolved.target_entry_id, delta: resolved.damage, damageType: resolved.damage_type, actionId: resolved.action_id, resultId: resolved.result_id });
  }
  if (resolved.concentration_check) {
    invoke(callbacks, 'onConcentrationCheck', {
      entryId: resolved.target_entry_id,
      ...resolved.concentration_check,
      source: 'damage',
      damage: resolved.damage,
    });
  }
  invoke(callbacks, 'onRoll', {
    ...resolved,
    summary: resolved.reason,
    description: resolved.reason,
    skip_confirm: true,
    confirmed: true,
    skip_roll: true,
  });
}


function resolveAttackSequencePayload(payload = {}) {
  const actionId = ensureCombatActionId(payload, "attack");
  const rows = safeArray(payload.attack_sequence).slice(0, Math.max(1, Math.min(6, safeNumber(payload.attack_count, 1))));
  const attacks = (rows.length ? rows : [{
    attack_name: payload.attack_name,
    attack_bonus: payload.attack_bonus,
    damage_dice: payload.damage_dice,
    damage_type: payload.damage_type,
    target_entry_id: payload.target_entry_id,
    target_name: payload.target_name,
    target_ac: payload.target_ac,
    target_resistances: payload.target_resistances,
    target_immunities: payload.target_immunities,
    target_vulnerabilities: payload.target_vulnerabilities,
    target_concentrating: payload.target_concentrating,
    target_con_save_modifier: payload.target_con_save_modifier,
  }]).map((row, index) => (payload.monster_action_id || safeArray(row.monster_damage_parts).length > 1 ? resolveMonsterAttackPayload : resolveAttackPayload)({
    ...payload,
    ...row,
    action_id: actionId,
    result_index: index,
    sequence_index: index,
    turn_resource: "none",
  }));

  const hits = attacks.filter((item) => item.hit).length;
  const crits = attacks.filter((item) => item.critical).length;
  const totalDamage = attacks.reduce((sum, item) => sum + Math.max(0, safeNumber(item.damage, 0)), 0);
  const compact = attacks.map((item, index) => {
    const state = item.critical ? "крит" : item.hit ? "попадание" : "промах";
    return `${index + 1}. ${item.attack_name || "Атака"} → ${item.target_name || "цель"}: ${item.attack_total} против КД ${item.target_ac || "?"}, ${state}${item.damage ? `, ${item.damage} урона` : ""}`;
  }).join("; ");
  const actor = displayText(payload.actor_name, "Участник");
  const reason = `${actor}: серия из ${attacks.length} атак; ${compact}. Итог: ${hits}/${attacks.length} попаданий${crits ? `, критов ${crits}` : ""}, суммарно ${totalDamage} урона.`;

  return {
    ...payload,
    action_id: actionId,
    event_type: "attack",
    action_type: "attack",
    attack_count: attacks.length,
    attack_results: attacks,
    target_results: attacks,
    target_entry_id: attacks[0]?.target_entry_id || payload.target_entry_id,
    target_name: [...new Set(attacks.map((item) => item.target_name).filter(Boolean))].join(", "),
    damage: totalDamage,
    hits,
    misses: attacks.length - hits,
    criticals: crits,
    outcome: `${hits}/${attacks.length} попаданий`,
    reason,
    skip_roll: true,
  };
}

function invokeResolvedAttackSequence(callbacks, payload) {
  const resolved = resolveAttackSequencePayload(payload);
  if (!resolved.attack_results?.length) {
    window.alert("Не удалось собрать серию атак.");
    return;
  }
  if (resolved.attack_results.some((item) => !item.target_entry_id)) {
    window.alert("Для каждой атаки серии выбери цель.");
    return;
  }
  const lines = resolved.attack_results.map((item, index) => `${index + 1}. ${item.attack_name || "Атака"} → ${item.target_name}: ${item.critical ? "крит" : item.hit ? "попадание" : "промах"}${item.damage ? `, ${item.damage} урона` : ""}`);
  if (!confirmCombatAction(`Подтвердить серию из ${resolved.attack_results.length} атак?\n\n${lines.join("\n")}\n\nОсновное действие будет потрачено один раз.`)) return;

  if (payload.turn_resource && payload.turn_resource !== "none" && payload.entry_id) {
    invoke(callbacks, "onSpendTurnResource", {
      entryId: payload.entry_id,
      resource: payload.turn_resource,
      actionType: resolved.attack_results.length > 1 ? "multiattack" : "attack",
      amount: 1,
    });
  }

  resolved.attack_results.forEach((item) => {
    if (item.hit && item.target_entry_id && item.damage > 0) {
      invoke(callbacks, "onDamage", {
        entryId: item.target_entry_id,
        delta: item.damage,
        damageType: item.damage_type,
        source: item.attack_name,
        formula: item.damage_dice,
        roll: item.damage_roll,
        actionId: item.action_id,
        resultId: item.result_id,
      });
    }
    if (item.concentration_check) {
      invoke(callbacks, "onConcentrationCheck", {
        entryId: item.target_entry_id,
        ...item.concentration_check,
        source: item.attack_name || "damage",
        damage: item.damage,
        action_id: item.action_id,
        result_id: item.result_id,
      });
    }
  });

  invoke(callbacks, "onRoll", {
    ...resolved,
    type: "attack",
    summary: resolved.reason,
    description: resolved.reason,
    confirmed: true,
    skip_confirm: true,
    skip_roll: true,
  });
}

function invokeResolvedAttack(callbacks, payload) {
  const resolved = payload.event_type === "spell" && String(payload.spell_mode || "").toLowerCase() === "attack"
    ? resolveSpellAttackPayload(payload)
    : resolveAttackPayload(payload);
  const confirmText = `Подтвердить ${resolved.event_type === "spell" ? "атаку заклинанием" : "атаку"}?\n\n${resolved.reason}`;
  if (!confirmCombatAction(confirmText)) return;

  if (resolved.turn_resource && resolved.turn_resource !== "none" && resolved.entry_id) {
    invoke(callbacks, "onSpendTurnResource", {
      entryId: resolved.entry_id,
      resource: resolved.turn_resource,
      actionType: resolved.action_type || resolved.event_type,
      amount: 1,
    });
  }

  if (resolved.hit && resolved.target_entry_id && resolved.damage > 0) {
    invoke(callbacks, "onDamage", { entryId: resolved.target_entry_id, delta: resolved.damage, damageType: resolved.damage_type, actionId: resolved.action_id, resultId: resolved.result_id });
  }
  if (resolved.concentration_check) {
    invoke(callbacks, "onConcentrationCheck", {
      entryId: resolved.target_entry_id,
      ...resolved.concentration_check,
      source: "damage",
      damage: resolved.damage,
      action_id: resolved.action_id,
      result_id: resolved.result_id,
    });
  }

  invoke(callbacks, "onRoll", {
    ...resolved,
    event_type: resolved.event_type,
    type: resolved.event_type,
    summary: resolved.reason,
    description: resolved.reason,
    reason: resolved.reason,
    skip_confirm: true,
    confirmed: true,
    skip_roll: true,
  });
}


function updateAttackSequenceRows(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer) return;
  const countSelect = composer.querySelector("[data-combat-attack-count]");
  const count = Math.max(1, Math.min(6, safeNumber(countSelect?.value, 1)));
  composer.querySelectorAll("[data-combat-attack-sequence-row]").forEach((row, index) => {
    const active = index < count;
    row.hidden = !active;
    row.classList.toggle("is-active", active);
  });
  const badge = composer.querySelector("[data-combat-attack-sequence-badge]");
  if (badge) badge.textContent = `${count} ${count === 1 ? "атака" : count < 5 ? "атаки" : "атак"}`;
}

function bindAttackSequenceControls(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || composer.dataset.boundAttackSequence === "1") return;
  composer.dataset.boundAttackSequence = "1";
  composer.querySelector("[data-combat-attack-count]")?.addEventListener("change", () => updateAttackSequenceRows(root));
  composer.addEventListener("change", (event) => {
    const select = event.target?.closest?.('[data-combat-sequence-field="attack_id"]');
    if (!select) return;
    const row = select.closest("[data-combat-attack-sequence-row]");
    const option = select.options?.[select.selectedIndex];
    const preview = row?.querySelector("[data-combat-sequence-preview]");
    if (preview && option) {
      const bonus = safeNumber(option.dataset.attackBonus, 0);
      const dice = option.dataset.damageDice || "урон не указан";
      const type = option.dataset.damageType || "";
      preview.textContent = `d20 ${bonus >= 0 ? "+" : ""}${bonus}; ${dice}${type ? ` ${type}` : ""}`;
    }
  });
  updateAttackSequenceRows(root);
}

function bindAttackPresetControls(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || composer.dataset.boundAttackPresets === "1") return;
  composer.dataset.boundAttackPresets = "1";
  composer.querySelectorAll('[data-combat-roll-field="attack_preset"]').forEach((select) => {
    select.addEventListener("change", () => {
      const option = select.options?.[select.selectedIndex];
      if (!option) return;
      const name = option.dataset.attackName || "";
      const bonus = option.dataset.attackBonus || "0";
      const damageDice = option.dataset.damageDice || "";
      const damageType = option.dataset.damageType || "";
      const attackRange = option.dataset.attackRange || "";
      const attackReach = option.dataset.attackReach || "0";
      const attackType = option.dataset.attackType || "";
      if (name) setRollField(composer, "attack_name", name);
      setRollField(composer, "attack_bonus", bonus);
      if (damageDice) setRollField(composer, "damage_dice", damageDice);
      if (damageType) setRollField(composer, "damage_type", damageType);
      setRollField(composer, "attack_range", attackRange);
      setRollField(composer, "attack_reach_ft", attackReach);
      setRollField(composer, "attack_kind", attackType);
      setRollField(composer, "reason", name || "Атака");
    });
  });
}

function updateSpellCastLevelControl(root, baseLevelValue = 0) {
  const composer = root.querySelector("[data-combat-composer]");
  const select = composer?.querySelector('[data-combat-roll-field="spell_cast_level"]');
  if (!composer || !select) return;
  const baseLevel = Math.max(0, safeNumber(baseLevelValue, 0));
  const options = Array.from(select.options || []);

  options.forEach((option) => {
    const level = Math.max(0, safeNumber(option.value, 0));
    option.disabled = baseLevel === 0 ? level !== 0 : level < baseLevel;
  });

  if (baseLevel === 0) {
    const cantripIndex = options.findIndex((option) => safeNumber(option.value, -1) === 0);
    select.selectedIndex = cantripIndex >= 0 ? cantripIndex : 0;
    return;
  }

  const current = options[select.selectedIndex];
  const currentUsable = current
    && safeNumber(current.value, -1) >= baseLevel
    && (current.dataset.slotTracked === "0" || safeNumber(current.dataset.slotRemaining, 0) > 0);
  if (currentUsable) return;

  const exactUsableIndex = options.findIndex((option) => safeNumber(option.value, -1) === baseLevel
    && (option.dataset.slotTracked === "0" || safeNumber(option.dataset.slotRemaining, 0) > 0));
  const firstUsableIndex = options.findIndex((option) => safeNumber(option.value, -1) >= baseLevel
    && (option.dataset.slotTracked === "0" || safeNumber(option.dataset.slotRemaining, 0) > 0));
  const fallbackIndex = options.findIndex((option) => safeNumber(option.value, -1) === baseLevel);
  const anyFallbackIndex = options.findIndex((option) => safeNumber(option.value, -1) >= baseLevel);
  select.selectedIndex = [exactUsableIndex, firstUsableIndex, fallbackIndex, anyFallbackIndex].find((index) => index >= 0) ?? 0;
}

function updateSpellUpcastPreview(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer) return;
  const read = (field, fallback = 0) => safeNumber(composer.querySelector(`[data-combat-roll-field="${field}"]`)?.value, fallback);
  const write = (field, value) => setRollField(composer, field, String(value), { emit: false });
  const baseLevel = Math.max(0, read("spell_level", 0));
  const castLevel = baseLevel > 0 ? Math.max(baseLevel, read("spell_cast_level", baseLevel)) : 0;
  const levels = Math.max(0, castLevel - baseLevel);
  const baseArea = Math.max(0, read("spell_base_area_size", read("spell_area_size", 0)));
  const baseTargets = Math.max(1, read("spell_base_max_targets", read("spell_max_targets", 1)));
  const areaPerLevel = Math.max(0, read("spell_upcast_area", 0));
  const targetsPerLevel = Math.max(0, read("spell_upcast_targets", 0));
  write("spell_area_size", baseArea + (levels * areaPerLevel));
  write("spell_max_targets", baseTargets + (levels * targetsPerLevel));
  updateMultiTargetCount(root);
}

function getSelectedSpellSlotValidation(root, payload = {}) {
  const level = Math.max(0, safeNumber(payload.spell_cast_level ?? payload.spell_level, 0));
  if (level <= 0) return { ok: true, cantrip: true, level: 0, pool_id: "cantrip", pool_type: "cantrip" };
  const select = root.querySelector('[data-combat-roll-field="spell_cast_level"]');
  const option = select?.options?.[select.selectedIndex];
  if (!option) return { ok: false, level, tracked: true, remaining: 0, pool_id: "", pool_type: "" };
  const tracked = option.dataset.slotTracked !== "0";
  const poolId = String(option.dataset.slotPoolId || "");
  const poolType = String(option.dataset.slotPoolType || "");
  const poolLabel = String(option.dataset.slotPoolLabel || "Ячейки заклинаний");
  if (!tracked) return { ok: true, level, tracked: false, untracked: true, remaining: null, pool_id: poolId, pool_type: poolType, pool_label: poolLabel };
  const remaining = Math.max(0, safeNumber(option.dataset.slotRemaining, 0));
  const total = Math.max(0, safeNumber(option.dataset.slotTotal, 0));
  return { ok: remaining > 0, level, tracked: true, remaining, total, pool_id: poolId, pool_type: poolType, pool_label: poolLabel };
}

function getSelectedClassResourceValidation(payload = {}) {
  if (!payload.class_resource_id || payload.class_resource_cost <= 0) return { ok: true, tracked: false };
  if (payload.class_resource_remaining === null || payload.class_resource_total === null) {
    return { ok: true, tracked: false, resource_id: payload.class_resource_id };
  }
  return {
    ok: payload.class_resource_remaining >= payload.class_resource_cost,
    tracked: true,
    resource_id: payload.class_resource_id,
    label: payload.class_resource_label || payload.class_resource_key || "Классовый ресурс",
    remaining: payload.class_resource_remaining,
    total: payload.class_resource_total,
    cost: payload.class_resource_cost,
  };
}

function applySelectedSpellcastingProfile(root, requestedClassId = "") {
  const composer = root.querySelector("[data-combat-composer]");
  const select = composer?.querySelector('[data-combat-roll-field="spellcasting_profile_id"]');
  if (!composer || !select?.options?.length) return false;
  const requested = String(requestedClassId || "").trim();
  if (requested) {
    const index = Array.from(select.options).findIndex((option) => String(option.dataset.castingClassId || option.value || "") === requested);
    if (index >= 0) select.selectedIndex = index;
  }
  const option = select.options[select.selectedIndex];
  if (!option) return false;
  setRollField(composer, "spellcasting_class_id", option.dataset.castingClassId || option.value || "", { emit: false });
  setRollField(composer, "spellcasting_class_name", option.dataset.castingClassName || "", { emit: false });
  setRollField(composer, "spellcasting_ability", option.dataset.castingAbility || "", { emit: false });
  setRollField(composer, "spell_attack_bonus", option.dataset.castingAttackBonus || "0", { emit: false });
  setRollField(composer, "save_dc", option.dataset.castingSaveDc || "0", { emit: false });
  return true;
}

function applySpellPreset(root, select) {
  const composer = root.querySelector("[data-combat-composer]");
  const option = select?.options?.[select.selectedIndex];
  if (!composer || !option || !option.dataset.spellName) return false;
  const data = option.dataset;
  setRollField(composer, "spell_id", data.spellId || "", { emit: false });
  setRollField(composer, "spell_name", data.spellName || "", { emit: false });
  setRollField(composer, "spell_level", data.spellLevel || "0", { emit: false });
  applySelectedSpellcastingProfile(root, data.spellSourceClassId || "");
  if (data.spellSourceClassId) setRollField(composer, "spellcasting_class_id", data.spellSourceClassId, { emit: false });
  if (data.spellSourceClassName) setRollField(composer, "spellcasting_class_name", data.spellSourceClassName, { emit: false });
  if (data.spellCastingAbility) setRollField(composer, "spellcasting_ability", data.spellCastingAbility, { emit: false });
  setRollField(composer, "spell_resource", data.spellResource || "action", { emit: false });
  setRollField(composer, "spell_mode", data.spellMode || "effect", { emit: false });
  setRollField(composer, "spell_range", data.spellRange || "", { emit: false });
  setRollField(composer, "spell_duration", data.spellDuration || "", { emit: false });
  setRollField(composer, "spell_activation", data.spellActivation || "", { emit: false });
  setRollField(composer, "spell_effect", data.spellEffect || "", { emit: false });
  setRollField(composer, "damage_dice", data.spellDamageDice || "", { emit: false });
  setRollField(composer, "damage_type", data.spellDamageType || "", { emit: false });
  setRollField(composer, "spell_attack_bonus", data.spellAttackBonus || "0", { emit: false });
  setRollField(composer, "save_dc", data.spellSaveDc || "0", { emit: false });
  setRollField(composer, "spell_save_ability", data.spellSaveAbility || "dex", { emit: false });
  setRollField(composer, "spell_save_result", data.spellSaveResult || "none", { emit: false });
  setRollField(composer, "spell_concentration", data.spellConcentration === "1" ? "1" : "0", { emit: false });
  setRollField(composer, "spell_area_shape", data.spellAreaShape || "single", { emit: false });
  setRollField(composer, "spell_area_size", data.spellAreaSize || "0", { emit: false });
  setRollField(composer, "spell_max_targets", data.spellMaxTargets || "1", { emit: false });
  setRollField(composer, "spell_base_damage_dice", data.spellDamageDice || "", { emit: false });
  setRollField(composer, "spell_upcast_dice", data.spellUpcastDice || "", { emit: false });
  setRollField(composer, "spell_upcast_flat", data.spellUpcastFlat || "0", { emit: false });
  setRollField(composer, "spell_upcast_targets", data.spellUpcastTargets || "0", { emit: false });
  setRollField(composer, "spell_upcast_area", data.spellUpcastArea || "0", { emit: false });
  setRollField(composer, "spell_base_area_size", data.spellAreaSize || "0", { emit: false });
  setRollField(composer, "spell_base_max_targets", data.spellMaxTargets || "1", { emit: false });
  const baseLevel = Math.max(0, safeNumber(data.spellLevel, 0));
  updateSpellCastLevelControl(root, baseLevel);
  updateSpellUpcastPreview(root);
  setRollField(composer, "turn_resource", data.spellResource || "action", { emit: false });
  setRollField(composer, "reason", data.spellName || "Заклинание", { emit: false });
  const meta = composer.querySelector("[data-combat-spell-meta]");
  if (meta) {
    const parts = [data.spellActivation || getTurnResourceMeta(data.spellResource || "action").label, data.spellRange || "дальность не указана", data.spellDuration || ""];
    if (data.spellConcentration === "1") parts.push("концентрация");
    const remaining = Number(data.spellSlotRemaining);
    if (Number.isFinite(remaining) && remaining !== Infinity && Number(data.spellLevel || 0) > 0) parts.push(`ячеек осталось: ${remaining}`);
    meta.textContent = parts.filter(Boolean).join(" • ");
  }
  updateComposerMode(root, "spell", { resource: data.spellResource || "action" });
  return true;
}

function selectAttackById(root, attackId, fallback = {}) {
  const composer = root.querySelector("[data-combat-composer]");
  const select = composer?.querySelector('[data-combat-roll-field="attack_preset"]');
  if (!composer) return false;
  const id = String(attackId || "").trim();
  if (select && id) {
    const index = Array.from(select.options || []).findIndex((option) => String(option.dataset.attackId || option.value || "") === id);
    if (index >= 0) {
      select.selectedIndex = index;
      const option = select.options[index];
      setRollField(composer, "attack_name", option.dataset.attackName || fallback.name || "Атака", { emit: false });
      setRollField(composer, "attack_bonus", option.dataset.attackBonus || fallback.bonus || "0", { emit: false });
      setRollField(composer, "damage_dice", option.dataset.damageDice || fallback.damageDice || "", { emit: false });
      setRollField(composer, "damage_type", option.dataset.damageType || fallback.damageType || "", { emit: false });
      setRollField(composer, "monster_damage_parts", option.dataset.damageParts || JSON.stringify(safeArray(fallback.damageParts)), { emit: false });
      setRollField(composer, "attack_range", option.dataset.attackRange || fallback.range || "", { emit: false });
      setRollField(composer, "attack_reach_ft", option.dataset.attackReach || fallback.reach || "0", { emit: false });
      setRollField(composer, "attack_kind", option.dataset.attackType || fallback.attackType || "", { emit: false });
      setRollField(composer, "reason", option.dataset.attackName || fallback.name || "Атака", { emit: false });
      return true;
    }
  }
  setRollField(composer, "attack_name", fallback.name || "Атака", { emit: false });
  setRollField(composer, "attack_bonus", fallback.bonus ?? "0", { emit: false });
  setRollField(composer, "damage_dice", fallback.damageDice || "", { emit: false });
  setRollField(composer, "damage_type", fallback.damageType || "", { emit: false });
  setRollField(composer, "monster_damage_parts", JSON.stringify(safeArray(fallback.damageParts)), { emit: false });
  setRollField(composer, "attack_range", fallback.range || "", { emit: false });
  setRollField(composer, "attack_reach_ft", fallback.reach || "0", { emit: false });
  setRollField(composer, "attack_kind", fallback.attackType || "", { emit: false });
  setRollField(composer, "reason", fallback.name || "Атака", { emit: false });
  return Boolean(fallback.name || fallback.damageDice);
}

function selectSpellById(root, spellId, resourceKey = "action") {
  const select = root.querySelector('[data-combat-roll-field="spell_preset"]');
  if (!select?.options?.length) return false;
  const id = String(spellId || "").trim();
  const resource = String(resourceKey || "action");
  let index = -1;
  if (id) index = Array.from(select.options).findIndex((option) => String(option.dataset.spellId || option.value || "") === id);
  if (index < 0) index = Array.from(select.options).findIndex((option) => option.dataset.spellResource === resource && option.dataset.spellName);
  if (index < 0) return false;
  select.selectedIndex = index;
  return applySpellPreset(root, select);
}

function selectFirstSpellForResource(root, resourceKey) {
  const select = root.querySelector('[data-combat-roll-field="spell_preset"]');
  if (!select?.options?.length) return false;
  const key = String(resourceKey || "action");
  const index = Array.from(select.options).findIndex((option) => option.dataset.spellResource === key && option.dataset.spellName);
  if (index < 0) return false;
  select.selectedIndex = index;
  return applySpellPreset(root, select);
}

function bindSpellPresetControls(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || composer.dataset.boundSpellPresets === "1") return;
  composer.dataset.boundSpellPresets = "1";
  composer.querySelectorAll('[data-combat-roll-field="spell_preset"]').forEach((select) => {
    select.addEventListener("change", () => applySpellPreset(root, select));
    const activeMode = String(composer.querySelector('[data-combat-roll-field="action_type"]')?.value || "attack");
    if (activeMode === "spell" && select.options?.[select.selectedIndex]?.dataset?.spellName) applySpellPreset(root, select);
  });
  composer.querySelector('[data-combat-roll-field="spell_cast_level"]')?.addEventListener("change", () => updateSpellUpcastPreview(root));
  composer.querySelector('[data-combat-roll-field="spellcasting_profile_id"]')?.addEventListener("change", () => {
    applySelectedSpellcastingProfile(root);
    syncComposerVisibleSummary(root);
  });
}

function bindComposerModeControls(root) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || composer.dataset.boundComposerMode === "1") return;
  composer.dataset.boundComposerMode = "1";

  const eventSelect = composer.querySelector('[data-combat-roll-field="event_type"]');
  eventSelect?.addEventListener("change", () => {
    if (composer.dataset.updatingComposerMode === "1") return;
    const preset = getActionPreset(eventSelect.value);
    updateComposerMode(root, preset.key || eventSelect.value, { resource: preset.resource || "none" });
  });

  const actionType = composer.querySelector('[data-combat-roll-field="action_type"]')?.value || "attack";
  updateComposerMode(root, actionType);
}


function syncComposerVisibleSummary(root) {
  const composer = root?.querySelector?.("[data-combat-composer]");
  if (!composer) return;

  const actorSelect = composer.querySelector('[data-combat-roll-field="actor_entry_id"]');
  const targetSelect = composer.querySelector('[data-combat-roll-field="target_entry_id"]');
  const resourceField = composer.querySelector('[data-combat-roll-field="turn_resource"]');
  const actorName = actorSelect?.options?.[actorSelect.selectedIndex]?.textContent?.trim() || "GM / система";
  const targetName = targetSelect?.options?.[targetSelect.selectedIndex]?.textContent?.trim() || "Без цели";
  const actionName = String(composer.dataset.selectedActionChoice || "Выбери действие").trim() || "Выбери действие";

  const actorNode = composer.querySelector("[data-combat-visible-actor]");
  const titleNode = composer.querySelector("[data-combat-selected-action-title]");
  const resourceNode = composer.querySelector("[data-combat-composer-resource-label]");
  if (actorNode) actorNode.textContent = actorName;
  if (titleNode) titleNode.textContent = actionName;
  if (resourceNode) resourceNode.textContent = getTurnResourceMeta(resourceField?.value || "none").label;

  const visibleTargetSelect = composer.querySelector("[data-combat-visible-target-select]");
  if (visibleTargetSelect && visibleTargetSelect !== targetSelect) visibleTargetSelect.value = targetSelect?.value || "";
  composer.dataset.visibleTargetName = targetName;
  syncCombatTargetingPreview(root);
}

async function ensureCombatMechanicsGlossary() {
  if (COMBAT_MECHANICS_GLOSSARY_READY) return COMBAT_MECHANICS_GLOSSARY;
  try {
    COMBAT_MECHANICS_GLOSSARY = await loadCombatMechanicsGlossary();
  } catch (error) {
    console.warn("[combat] Справочник механик недоступен, используются локальные подсказки:", error);
    COMBAT_MECHANICS_GLOSSARY = {};
  }
  COMBAT_MECHANICS_GLOSSARY_READY = true;
  return COMBAT_MECHANICS_GLOSSARY;
}

function resolveCombatMechanicTooltip(key, glossary = {}) {
  const normalizedKey = normalizeCombatMechanicKey(key);
  const fromDataset = getCombatMechanicTooltip(normalizedKey, glossary);
  const local = getLocalCombatMechanicTooltip(normalizedKey);
  const datasetFound = Boolean(glossary?.[normalizedKey]);

  // У локальной памятки приоритет только тогда, когда датасет не нашёл запись.
  // Для встроенных понятий сцены и КД локальная запись является полноценным источником.
  if (local && !datasetFound) return { ...local, key: normalizedKey, sourceMode: "local" };
  if (datasetFound) return { ...fromDataset, key: normalizedKey, sourceMode: "dataset" };
  if (local) return { ...local, key: normalizedKey, sourceMode: "local" };
  return { ...fromDataset, key: normalizedKey, sourceMode: "missing" };
}

function paintCombatMechanicDialog(dialog, tooltip = {}) {
  const title = dialog.querySelector("[data-combat-mechanic-title]");
  const short = dialog.querySelector("[data-combat-mechanic-short]");
  const full = dialog.querySelector("[data-combat-mechanic-full]");
  const rules = dialog.querySelector("[data-combat-mechanic-rules]");
  const status = dialog.querySelector("[data-combat-mechanic-status]");
  const source = dialog.querySelector("[data-combat-mechanic-source]");

  if (title) title.textContent = tooltip.title || "Механика";
  if (short) short.textContent = tooltip.short || "Описание пока не найдено.";

  const fullLines = safeArray(tooltip.full).filter(Boolean);
  if (full) {
    full.innerHTML = fullLines.map((line) => `<p>${escapeHtml(String(line))}</p>`).join("");
    full.hidden = !fullLines.length;
  }

  const lines = [
    ...safeArray(tooltip.rules),
    ...safeArray(tooltip.examples).map((item) => `Пример: ${item}`),
  ].filter(Boolean);
  if (rules) {
    rules.innerHTML = lines.map((line) => `<li>${escapeHtml(String(line))}</li>`).join("");
    rules.hidden = !lines.length;
  }

  if (status) {
    status.textContent = tooltip.sourceMode === "dataset"
      ? "Полное объяснение из общего справочника механик"
      : tooltip.sourceMode === "local"
        ? "Локальная памятка: работает даже без загрузки JSON"
        : "Термин пока отсутствует в справочнике";
  }
  if (source) source.textContent = tooltip.source ? `Источник: ${tooltip.source}` : "Источник: D&D Trader";
}

function getCombatMechanicDialog(root) {
  // Portal хранится в document.body: position: fixed больше не ломается из-за
  // transform/overflow контейнеров Master Room. Скрытый шаблон текущего рендера
  // переносится в body только при первом открытии.
  const globalDialog = document.querySelector("[data-combat-mechanic-dialog][data-combat-portal='1']");
  if (globalDialog) return globalDialog;

  const localDialog = root?.querySelector?.("[data-combat-mechanic-dialog]");
  if (!localDialog) return null;
  localDialog.dataset.combatPortal = "1";
  document.body.appendChild(localDialog);
  bindCombatMechanicPortal(localDialog);
  return localDialog;
}

function positionCombatMechanicDialog(dialog, anchor) {
  if (!dialog || dialog.hidden) return;
  const card = dialog.querySelector(".combat-mechanic-dialog-card");
  if (!card) return;

  const viewportWidth = Math.max(320, window.innerWidth || document.documentElement.clientWidth || 320);
  const viewportHeight = Math.max(320, window.innerHeight || document.documentElement.clientHeight || 320);
  const margin = viewportWidth <= 640 ? 8 : 12;
  const gap = 10;
  const anchorRect = anchor?.isConnected
    ? anchor.getBoundingClientRect()
    : { left: viewportWidth / 2, right: viewportWidth / 2, top: viewportHeight / 2, bottom: viewportHeight / 2, width: 0, height: 0 };

  // Сначала измеряем карточку в безопасной точке, затем выбираем сторону.
  card.style.left = `${margin}px`;
  card.style.top = `${margin}px`;
  const cardRect = card.getBoundingClientRect();
  const cardWidth = Math.min(cardRect.width || 430, viewportWidth - margin * 2);
  const cardHeight = Math.min(cardRect.height || 320, viewportHeight - margin * 2);
  const roomBelow = viewportHeight - anchorRect.bottom - margin;
  const roomAbove = anchorRect.top - margin;
  const placeAbove = roomBelow < Math.min(cardHeight, 280) && roomAbove > roomBelow;

  let top = placeAbove
    ? anchorRect.top - gap - cardHeight
    : anchorRect.bottom + gap;
  top = Math.max(margin, Math.min(top, viewportHeight - cardHeight - margin));

  // По умолчанию карточка начинается у левого края кнопки. Если справа тесно,
  // она выравнивается по правому краю кнопки и всё равно остаётся в viewport.
  let left = anchorRect.left;
  if (left + cardWidth > viewportWidth - margin) left = anchorRect.right - cardWidth;
  left = Math.max(margin, Math.min(left, viewportWidth - cardWidth - margin));

  const anchorCenter = anchorRect.left + anchorRect.width / 2;
  const arrowLeft = Math.max(16, Math.min(anchorCenter - left - 6, cardWidth - 28));
  dialog.dataset.combatPlacement = placeAbove ? "above" : "below";
  card.style.setProperty("--combat-help-left", `${Math.round(left)}px`);
  card.style.setProperty("--combat-help-top", `${Math.round(top)}px`);
  card.style.setProperty("--combat-help-arrow-left", `${Math.round(arrowLeft)}px`);
  card.style.setProperty("--combat-help-arrow-top", "-6px");
}

function closeCombatMechanicDialog(rootOrDialog, { restoreFocus = true } = {}) {
  const dialog = rootOrDialog?.matches?.("[data-combat-mechanic-dialog]")
    ? rootOrDialog
    : document.querySelector("[data-combat-mechanic-dialog][data-combat-portal='1']")
      || rootOrDialog?.querySelector?.("[data-combat-mechanic-dialog]");
  if (!dialog) return;
  dialog.hidden = true;
  const anchor = dialog.__combatMechanicAnchor;
  dialog.__combatMechanicAnchor = null;
  if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
}

function bindCombatMechanicPortal(dialog) {
  if (!dialog || dialog.dataset.boundCombatPortal === "1") return;
  dialog.dataset.boundCombatPortal = "1";

  dialog.addEventListener("click", (event) => {
    const close = event.target instanceof Element
      ? event.target.closest('[data-combat-action="close-mechanic-dialog"]')
      : null;
    if (!close) return;
    event.preventDefault();
    closeCombatMechanicDialog(dialog);
  });

  document.addEventListener("pointerdown", (event) => {
    if (dialog.hidden) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const anchor = dialog.__combatMechanicAnchor;
    if (path.includes(dialog) || (anchor && path.includes(anchor))) return;
    closeCombatMechanicDialog(dialog, { restoreFocus: false });
  }, true);

  document.addEventListener("keydown", (event) => {
    if (dialog.hidden || event.key !== "Escape") return;
    event.preventDefault();
    closeCombatMechanicDialog(dialog);
  });

  const reposition = () => positionCombatMechanicDialog(dialog, dialog.__combatMechanicAnchor);
  window.addEventListener("resize", reposition, { passive: true });
  window.addEventListener("scroll", reposition, { passive: true, capture: true });
}

async function openCombatMechanicDialog(root, key, anchor = null) {
  const dialog = getCombatMechanicDialog(root);
  if (!dialog) return;

  const normalizedKey = normalizeCombatMechanicKey(key);
  dialog.hidden = false;
  dialog.dataset.mechanicKey = normalizedKey;
  dialog.__combatMechanicAnchor = anchor instanceof Element ? anchor : null;

  // Сначала рисуем встроенную памятку синхронно. Пользователь сразу видит
  // содержимое, даже если fetch завис, контейнер не отдаёт JSON или сеть упала.
  paintCombatMechanicDialog(dialog, resolveCombatMechanicTooltip(normalizedKey, {}));
  positionCombatMechanicDialog(dialog, dialog.__combatMechanicAnchor);
  dialog.querySelector(".combat-mechanic-dialog-close")?.focus({ preventScroll: true });

  const glossary = await ensureCombatMechanicsGlossary();
  // За время загрузки пользователь мог открыть другой термин или закрыть окно.
  if (dialog.hidden || dialog.dataset.mechanicKey !== normalizedKey) return;
  paintCombatMechanicDialog(dialog, resolveCombatMechanicTooltip(normalizedKey, glossary));
  positionCombatMechanicDialog(dialog, dialog.__combatMechanicAnchor);
}

function getMonsterResourceValidation(payload = {}) {
  if (!payload.monster_resource_id || payload.monster_resource_cost <= 0) return { ok: true, tracked: false };
  if (payload.monster_resource_current === null || payload.monster_resource_max === null) {
    return { ok: true, tracked: false, resource_id: payload.monster_resource_id };
  }
  const kind = String(payload.monster_resource_kind || "");
  const available = kind === "recharge"
    ? payload.monster_resource_current > 0
    : payload.monster_resource_current >= payload.monster_resource_cost;
  return {
    ok: available,
    tracked: true,
    resource_id: payload.monster_resource_id,
    label: payload.monster_resource_label || "Ресурс монстра",
    remaining: payload.monster_resource_current,
    total: payload.monster_resource_max,
    cost: payload.monster_resource_cost,
  };
}

function buildSpentMonsterResourcePatch(root, payload = {}) {
  if (!payload.monster_resource_id || payload.monster_resource_cost <= 0) return null;
  const entry = getCombatSceneRuntimeEntry(root, payload.entry_id);
  if (!entry) return null;
  const resources = getEntryMonsterResources(entry);
  const index = resources.findIndex((resource) => String(resource.id) === String(payload.monster_resource_id));
  if (index < 0) return null;
  const current = resources[index];
  let next = { ...current };
  if (current.kind === "recharge") next = { ...next, current: 0, ready: false };
  else if (Number.isFinite(Number(current.current))) next = { ...next, current: Math.max(0, Number(current.current) - payload.monster_resource_cost) };
  resources[index] = next;
  const byId = Object.fromEntries(resources.map((resource) => [resource.id, resource]));
  return {
    monster_resources: resources,
    monster_resources_by_id: byId,
    legendary_action_points: byId["legendary-action-points"] || entry.legendary_action_points || null,
  };
}

async function persistMonsterResourceAfterAction(root, callbacks, payload = {}) {
  const patch = buildSpentMonsterResourcePatch(root, payload);
  if (!patch || !payload.entry_id) return { ok: true, skipped: true };
  return invokeAsync(callbacks, "onSaveCombatant", { entryId: payload.entry_id, patch });
}

async function executeMonsterAction(root, callbacks, payload = {}) {
  const kind = String(payload.monster_action_kind || "utility").toLowerCase();
  let resolved = null;
  let message = "";
  if (kind === "multiattack" || Math.max(1, safeNumber(payload.attack_count, 1)) > 1) {
    resolved = resolveAttackSequencePayload({ ...payload, event_type: "attack", action_type: "attack" });
    message = `${payload.monster_action_name || "Мультиатака"}\n\n${safeArray(resolved.attack_results).map((item, index) => `${index + 1}. ${item.attack_name} → ${item.target_name}: ${item.critical ? "крит" : item.hit ? "попадание" : "промах"}${item.damage ? `, ${item.damage} урона` : ""}`).join("\n")}`;
  } else if (kind === "attack") {
    resolved = resolveMonsterAttackPayload({ ...payload, event_type: "attack", action_type: "attack" });
    message = resolved.reason;
  } else if (kind === "save") {
    const targets = safeArray(payload.multi_targets);
    resolved = targets.length > 1 || (payload.spell_area_shape && payload.spell_area_shape !== "single")
      ? resolveSpellSaveMultiPayload({ ...payload, event_type: "spell", action_type: "spell", spell_name: payload.monster_action_name, spell_level: 0, spell_cast_level: 0 })
      : resolveSpellSavePayload({ ...payload, event_type: "spell", action_type: "spell", spell_name: payload.monster_action_name, spell_level: 0, spell_cast_level: 0 });
    message = resolved.reason;
  } else {
    resolved = {
      ...payload,
      event_type: "effect",
      action_type: "effect",
      effect_name: payload.monster_action_name,
      reason: `${payload.actor_name || "Монстр"}: ${payload.monster_action_name || "Особое действие"}${payload.monster_action_description ? ` — ${payload.monster_action_description}` : ""}`,
      summary: payload.monster_action_description || payload.monster_action_name,
      description: payload.monster_action_description || payload.monster_action_name,
      confirmed: true,
      skip_confirm: true,
      skip_roll: true,
    };
    message = resolved.reason;
  }
  if (!resolved) return { ok: false, reason: "monster_action_not_resolved" };
  if (kind === "save") {
    const results = safeArray(resolved.target_results);
    if (!results.length && !resolved.target_entry_id) {
      window.alert("Для способности со спасброском выбери хотя бы одну цель.");
      return { ok: false, reason: "target_required" };
    }
  }
  if (!confirmCombatAction(`Подтвердить действие монстра?\n\n${message}`)) return { ok: false, reason: "cancelled" };
  const result = await invokeAsync(callbacks, "onRoll", {
    ...resolved,
    monster_action_id: payload.monster_action_id,
    monster_action_name: payload.monster_action_name,
    monster_action_kind: payload.monster_action_kind,
    monster_action_activation: payload.monster_action_activation,
    monster_action_section: payload.monster_action_section,
    monster_action_automation: payload.monster_action_automation,
    monster_resource_id: payload.monster_resource_id,
    monster_resource_kind: payload.monster_resource_kind,
    monster_resource_label: payload.monster_resource_label,
    monster_resource_cost: payload.monster_resource_cost,
    monster_resource_current: payload.monster_resource_current,
    monster_resource_max: payload.monster_resource_max,
    confirmed: true,
    skip_confirm: true,
    skip_roll: true,
  });
  if (result && result.ok === false) return result;
  if (!["attack", "multiattack", "save"].includes(kind) && payload.turn_resource && payload.turn_resource !== "none" && payload.entry_id) {
    const spent = await invokeAsync(callbacks, "onSpendTurnResource", {
      entryId: payload.entry_id,
      resource: payload.turn_resource,
      actionType: "monster_action",
      amount: 1,
    });
    if (spent && spent.ok === false) return spent;
  }
  const resourceResult = await persistMonsterResourceAfterAction(root, callbacks, payload);
  return resourceResult?.ok === false ? resourceResult : { ok: true, roll: result, resource: resourceResult };
}

function applyMonsterMultiattackProfile(root, profile = {}) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer) return;
  const count = Math.max(2, Math.min(6, safeNumber(profile.count, 2)));
  setRollField(composer, "attack_count", count, { emit: false });
  updateAttackSequenceRows(root);
  const expanded = [];
  safeArray(profile.sequence).forEach((item) => {
    const repeats = Math.max(1, safeNumber(item.count, 1));
    for (let i = 0; i < repeats; i += 1) expanded.push(item);
  });
  composer.querySelectorAll("[data-combat-attack-sequence-row]").forEach((row, index) => {
    if (index >= count) return;
    const planned = expanded[index];
    if (!planned?.action_id) return;
    const select = row.querySelector('[data-combat-sequence-field="attack_id"]');
    if (!select) return;
    const optionIndex = Array.from(select.options || []).findIndex((option) => String(option.value || option.dataset.attackId || "") === String(planned.action_id));
    if (optionIndex >= 0) select.selectedIndex = optionIndex;
  });
}

function applyMonsterActionTemplate(root, action = {}) {
  const composer = root.querySelector("[data-combat-composer]");
  if (!composer || !action?.id) return false;
  const fields = {
    monster_action_id: action.id,
    monster_action_name: action.name,
    monster_action_kind: action.action_kind,
    monster_action_activation: action.activation,
    monster_action_section: action.section,
    monster_action_automation: action.automation,
    monster_action_description: action.description,
    monster_resource_id: action.monster_resource_id || action.resource_id || "",
    monster_resource_kind: action.monster_resource_kind || action.usage?.kind || "",
    monster_resource_label: action.monster_resource_label || "",
    monster_resource_cost: action.monster_resource_cost || 0,
    monster_resource_current: action.monster_resource_current ?? "",
    monster_resource_max: action.monster_resource_max ?? "",
    monster_damage_parts: JSON.stringify(safeArray(action.damage_parts)),
  };
  Object.entries(fields).forEach(([field, value]) => setRollField(composer, field, value, { emit: false }));
  setRollField(composer, "reason", action.name, { emit: false });
  const resource = action.turn_resource || getMonsterActionTurnResource(action);
  setRollField(composer, "turn_resource", resource, { emit: false });

  if (action.action_kind === "multiattack") {
    setRollField(composer, "action_type", "attack", { emit: false });
    setRollField(composer, "event_type", "attack", { emit: false });
    applyMonsterMultiattackProfile(root, action.multiattack_profile || {});
  } else if (action.action_kind === "attack") {
    setRollField(composer, "action_type", "attack", { emit: false });
    setRollField(composer, "event_type", "attack", { emit: false });
    selectAttackById(root, action.id, {
      name: action.name,
      bonus: action.attack_bonus,
      damageDice: action.damage_dice,
      damageType: action.damage_type,
      damageParts: action.damage_parts,
      range: action.range,
      reach: action.reach_ft,
      attackType: action.attack_type,
    });
  } else if (action.action_kind === "save") {
    setRollField(composer, "action_type", "spell", { emit: false });
    setRollField(composer, "event_type", "spell", { emit: false });
    setRollField(composer, "spell_name", action.name, { emit: false });
    setRollField(composer, "spell_level", "0", { emit: false });
    setRollField(composer, "spell_cast_level", "0", { emit: false });
    setRollField(composer, "spell_mode", "save", { emit: false });
    setRollField(composer, "spell_effect", action.description || action.name, { emit: false });
    setRollField(composer, "spell_save_ability", action.save_ability || "dex", { emit: false });
    setRollField(composer, "save_dc", action.save_dc || 0, { emit: false });
    setRollField(composer, "spell_save_result", action.save_result || "none", { emit: false });
    setRollField(composer, "damage_dice", action.damage_dice || "", { emit: false });
    setRollField(composer, "damage_type", action.damage_type || "", { emit: false });
    const area = action.targeting?.area || {};
    const shape = area.shape === "sphere" || area.shape === "self_radius" ? "radius" : area.shape || "single";
    const size = area.radius_ft || area.length_ft || area.size_ft || 0;
    setRollField(composer, "spell_area_shape", shape, { emit: false });
    setRollField(composer, "spell_area_size", size, { emit: false });
    setRollField(composer, "spell_base_area_size", size, { emit: false });
    const maxTargets = action.targeting?.target_count || (shape === "single" ? 1 : 99);
    setRollField(composer, "spell_max_targets", maxTargets, { emit: false });
    setRollField(composer, "spell_base_max_targets", maxTargets, { emit: false });
  } else {
    setRollField(composer, "action_type", "effect", { emit: false });
    setRollField(composer, "event_type", "effect", { emit: false });
    setRollField(composer, "effect_name", action.name, { emit: false });
  }
  updateComposerMode(root, action.action_kind === "save" ? "spell" : action.action_kind === "attack" || action.action_kind === "multiattack" ? "attack" : "effect", { resource });
  syncCombatTargetingPreview(root);
  return true;
}

async function rollMonsterRecharge(root, control, callbacks = {}) {
  const entryId = String(control.dataset.combatEntryId || "");
  const resourceId = String(control.dataset.combatMonsterResourceId || "");
  const min = Math.max(1, safeNumber(control.dataset.combatMonsterRechargeMin, 6));
  const max = Math.max(min, safeNumber(control.dataset.combatMonsterRechargeMax, min));
  const entry = getCombatSceneRuntimeEntry(root, entryId);
  if (!entry || !resourceId) return;
  const resources = getEntryMonsterResources(entry);
  const index = resources.findIndex((resource) => String(resource.id) === resourceId);
  if (index < 0) return;
  const roll = rollOneDie(6);
  const success = roll >= min && roll <= max;
  resources[index] = { ...resources[index], current: success ? 1 : 0, ready: success };
  const byId = Object.fromEntries(resources.map((resource) => [resource.id, resource]));
  await invokeAsync(callbacks, "onSaveCombatant", {
    entryId,
    patch: {
      monster_resources: resources,
      monster_resources_by_id: byId,
      legendary_action_points: byId["legendary-action-points"] || entry.legendary_action_points || null,
    },
  });
  await invokeAsync(callbacks, "onRoll", {
    entry_id: entryId,
    actor_name: entry.name || "Монстр",
    event_type: "roll",
    action_type: "roll",
    dice: "1d6",
    roll_total: roll,
    outcome: success ? "перезарядка восстановлена" : "перезарядка не восстановлена",
    reason: `${entry.name || "Монстр"}: перезарядка «${resources[index].name}» — d6 = ${roll}, нужно ${min}${max !== min ? `–${max}` : ""}`,
    summary: success ? "Способность снова готова" : "Способность остаётся недоступной",
    confirmed: true,
    skip_confirm: true,
    skip_roll: true,
    turn_resource: "none",
  });
}


async function handleCombatAction(root, control, callbacks = {}) {
  const action = String(control.dataset.combatAction || "").trim();
  const entryId = String(control.dataset.combatEntryId || "").trim();

  if (["reaction-use", "reaction-skip", "reaction-cancel-move"].includes(action)) {
    const current = readRenderedReactionCombat(root);
    if (current.reaction_queue?.pending_action?.kind === "movement" && callbacks.onMovementReaction) {
      await invokeAsync(callbacks, "onMovementReaction", { action, queueId: current.reaction_queue.id, cursor: current.reaction_queue.cursor });
      return;
    }
    const result = resolveCombatReaction(current, { decision: action === "reaction-use" ? "use" : "skip" });
    const payload = { ...result, combat: result.combat, queue: result.combat?.reaction_queue, resumeAction: result.resume_action };
    const callbackNames = ["onReactionDecision", "onCombatChange", "onPatchCombat"];
    const callbackName = callbackNames.find((name) => typeof callbacks?.[name] === "function");
    if (callbackName) await invokeAsync(callbacks, callbackName, payload);
    else {
      root.__combatState = result.combat;
      const queueSource = root.querySelector("[data-combat-reaction-json]");
      if (queueSource) queueSource.textContent = JSON.stringify(result.combat?.reaction_queue || null);
      root.querySelector("[data-combat-reaction-window]")?.remove();
      if (!result.resume_action && result.combat?.reaction_queue?.status === "waiting") {
        root.insertAdjacentHTML("beforeend", renderCombatReactionWindow(result.combat));
      }
      root.dispatchEvent(new CustomEvent("combat:reaction-decision", { bubbles: true, detail: payload }));
    }
    return;
  }

  if (action === "show-mechanic") {
    openCombatMechanicDialog(root, String(control.dataset.combatMechanicKey || "").trim(), control);
    return;
  }
  if (action === "close-mechanic-dialog") {
    closeCombatMechanicDialog(root);
    return;
  }

  if (action === "next-turn" || action === "end-turn") {
    invoke(callbacks, "onNextTurn", {
      nextIndex: Math.max(0, safeNumber(control.dataset.combatNextIndex, 0)),
      roundDelta: Math.max(0, safeNumber(control.dataset.combatRoundDelta, 0)),
      skippedIds: String(control.dataset.combatSkippedIds || "").split(",").filter(Boolean),
    });
    return;
  }
  if (action === "focus-turn") {
    invoke(callbacks, "onFocusTurn", { turnIndex: Math.max(0, safeNumber(control.dataset.combatTurnIndex, 0)) });
    return;
  }
  if (action === "log-filter") {
    invoke(callbacks, "onLogFilter", { filter: String(control.dataset.combatLogFilter || "all").trim() || "all" });
    return;
  }
  if (action === "toggle-secondary") {
    invoke(callbacks, "onToggleSecondary", {});
    return;
  }
  if (action === "monster-recharge") {
    await rollMonsterRecharge(root, control, callbacks);
    return;
  }
  if (action === "quick-die") {
    const die = String(control.dataset.combatDie || "d20").trim() || "d20";
    setRollField(root, "dice", die, { emit: false });
    invoke(callbacks, "onRoll", { ...getRollPayload(root), dice: die, event_type: "roll", reason: "Быстрый бросок" });
    return;
  }
  if (action === "choose-again") {
    const workspace = control.closest(".room-action-workspace");
    workspace?.classList.remove("show-execution");
    workspace?.querySelector('[role="tab"][aria-selected="true"]')?.focus({preventScroll:true});
    workspace?.scrollIntoView({block:"nearest"});
    return;
  }
  if (action === "turn-tool") {
    const key = control.dataset.combatResourceKey;
    const panel = root.querySelector(`[data-battle-disclosure="${control.dataset.turnPanel}"]`);
    if (!panel) return;
    const close = panel.open && control.getAttribute("aria-expanded") === "true";
    const dock = control.closest(".turn-dock");
    if (close) dock.scrollIntoView({block:"nearest"});
    dock.querySelectorAll("button").forEach(btn=>btn.setAttribute("aria-expanded",String(!close && btn===control)));
    panel.open = !close;
    if (close) return;
    if (control.dataset.turnPanel === "actions") {
      panel.querySelector(".room-action-workspace")?.classList.remove("show-execution");
      syncResourcePickerState(root,key);
      setRollField(root,"turn_resource",key,{emit:false});
      setComposerAwaitingAction(root,key);
      syncComposerVisibleSummary(root);
    }
    const bar = dock.closest(".combat-board-turn");
    bar.scrollIntoView({block:"start"});
    return;
  }
  if (action === "resource-tab") {
    const resource = String(control.dataset.combatResourceKey || "action").trim() || "action";
    syncResourcePickerState(root, resource);
    setRollField(root, "turn_resource", resource, { emit: false });
    setComposerAwaitingAction(root, resource);
    if (resource === "movement") focusExternalMovementPanel(root);
    syncComposerVisibleSummary(root);
    return;
  }
  if (action === "focus-movement") {
    syncResourcePickerState(root, "movement");
    setRollField(root, "turn_resource", "movement", { emit: false });
    setComposerAwaitingAction(root, "movement");
    focusExternalMovementPanel(root);
    syncComposerVisibleSummary(root);
    return;
  }
  if (action === "action-template") {
    const actionType = String(control.dataset.combatTemplateAction || control.dataset.combatTemplateEvent || "roll");
    const resource = String(control.dataset.combatTemplateResource || getActionResource(actionType) || "none");
    if (!isResourceReadyInPicker(root, resource)) {
      window.alert(`${getTurnResourceMeta(resource).label} уже потрачено.`);
      return;
    }
    setRollField(root, "action_type", actionType, { emit: false });
    setRollField(root, "event_type", String(control.dataset.combatTemplateEvent || "roll"), { emit: false });
    setRollField(root, "turn_resource", resource, { emit: false });
    setRollField(root, "dice", String(control.dataset.combatTemplateDice || "d20"), { emit: false });
    setRollField(root, "reason", String(control.dataset.combatTemplateReason || ""), { emit: false });
    const composer = root.querySelector("[data-combat-composer]");
    if (composer) {
      composer.classList.remove("is-awaiting-action");
      composer.dataset.selectedActionChoice = String(control.dataset.combatTemplateLabel || control.dataset.combatTemplateReason || control.textContent || actionType).trim();
    }
    if (control.dataset.combatTemplateEffectName) setRollField(root, "effect_name", control.dataset.combatTemplateEffectName, { emit: false });
    setRollField(root, "class_resource_id", control.dataset.combatTemplateClassResourceId || "", { emit: false });
    setRollField(root, "class_resource_key", control.dataset.combatTemplateClassResourceKey || "", { emit: false });
    setRollField(root, "class_resource_label", control.dataset.combatTemplateClassResourceLabel || "", { emit: false });
    setRollField(root, "class_resource_cost", control.dataset.combatTemplateClassResourceCost || "0", { emit: false });
    setRollField(root, "class_resource_remaining", control.dataset.combatTemplateClassResourceRemaining || "", { emit: false });
    setRollField(root, "class_resource_total", control.dataset.combatTemplateClassResourceTotal || "", { emit: false });
    setRollField(root, "class_resource_source_class_id", control.dataset.combatTemplateClassResourceSourceClassId || "", { emit: false });
    if (control.dataset.combatTemplateMovementType) setRollField(root, "movement_type", control.dataset.combatTemplateMovementType, { emit: false });
    if (resource !== "none") syncResourcePickerState(root, resource);
    updateComposerMode(root, actionType, { resource });
    if (actionType === "attack") {
      selectAttackById(root, control.dataset.combatTemplateAttackId, {
        name: control.dataset.combatTemplateAttackName || control.dataset.combatTemplateLabel || "Атака",
        bonus: control.dataset.combatTemplateAttackBonus || "0",
        damageDice: control.dataset.combatTemplateDamageDice || "",
        damageType: control.dataset.combatTemplateDamageType || "",
        range: control.dataset.combatTemplateAttackRange || "",
        reach: control.dataset.combatTemplateAttackReach || "0",
        attackType: control.dataset.combatTemplateAttackType || "",
      });
    }
    if (actionType === "spell") {
      selectSpellById(root, control.dataset.combatTemplateSpellId, control.dataset.combatTemplateSpellResource || resource);
    }
    const monsterAction = decodeCombatTemplatePayload(control.dataset.combatTemplateMonsterAction || "");
    if (monsterAction) applyMonsterActionTemplate(root, monsterAction);

    if (composer) {
      const workspace = composer.closest(".room-action-workspace");
      if (workspace) {
        composer.classList.toggle("room-dodge", control.dataset.combatTemplateEffectName === "Уклонение");
        workspace.classList.add("show-execution");
        if (window.matchMedia("(max-width: 900px)").matches) {
          workspace.querySelector(".room-choose-again")?.focus({preventScroll:true});
          workspace.scrollIntoView({block:"start"});
        }
      }
      composer.classList.remove("is-action-selected");
      void composer.offsetWidth;
      composer.classList.add("is-action-selected");
    }
    syncComposerVisibleSummary(root);
    root.dispatchEvent(new CustomEvent("combat:action-selected", { bubbles: true, detail: { actionType, eventType: String(control.dataset.combatTemplateEvent || "roll"), resource } }));
    return;
  }
  if (action === "multi-target-team") {
    const team = String(control.dataset.combatTargetTeam || "");
    root.querySelectorAll("[data-combat-multi-target-row]").forEach((row) => {
      const input = row.querySelector("[data-combat-multi-target-checkbox]");
      if (!input) return;
      input.checked = String(row.dataset.targetTeam || "") === team;
      row.classList.toggle("is-selected", input.checked);
    });
    updateMultiTargetCount(root);
    return;
  }
  if (action === "multi-target-clear") {
    root.querySelectorAll("[data-combat-multi-target-checkbox]").forEach((input) => { input.checked = false; input.closest("[data-combat-multi-target-row]")?.classList.remove("is-selected"); });
    updateMultiTargetCount(root);
    return;
  }
  if (action === "roll") {
    const payload = getRollPayload(root);
    if (!isResourceReadyInPicker(root, payload.turn_resource)) {
      window.alert(`${getTurnResourceMeta(payload.turn_resource).label} уже потрачено. Заверши ход или выбери другой доступный ресурс.`);
      return;
    }
    const spellSelect = root.querySelector('[data-combat-roll-field="spell_preset"]');
    const spellOption = spellSelect?.options?.[spellSelect.selectedIndex];
    if (payload.event_type === "spell" && spellOption?.dataset?.spellPrepared === "0") {
      window.alert("Это заклинание не подготовлено и недоступно в бою.");
      return;
    }
    if (payload.event_type === "spell") {
      const slotValidation = getSelectedSpellSlotValidation(root, payload);
      if (!slotValidation.ok) {
        window.alert(`Нет свободных ячеек ${slotValidation.level} круга в пуле «${slotValidation.pool_label || "Ячейки заклинаний"}».`);
        return;
      }
      payload.spell_slot_pool_id = slotValidation.pool_id || payload.spell_slot_pool_id;
      payload.spell_slot_pool_type = slotValidation.pool_type || payload.spell_slot_pool_type;
      payload.spell_slot_pool_label = slotValidation.pool_label || payload.spell_slot_pool_label;
    }
    const classResourceValidation = getSelectedClassResourceValidation(payload);
    if (!classResourceValidation.ok) {
      window.alert(`${classResourceValidation.label}: недостаточно ресурса (${classResourceValidation.remaining}/${classResourceValidation.total}, требуется ${classResourceValidation.cost}).`);
      return;
    }
    const monsterResourceValidation = getMonsterResourceValidation(payload);
    if (!monsterResourceValidation.ok) {
      window.alert(`${monsterResourceValidation.label}: ресурс недоступен (${monsterResourceValidation.remaining}/${monsterResourceValidation.total}, требуется ${monsterResourceValidation.cost}).`);
      return;
    }
    const scenePrepared = prepareSceneAwarePayload(root, payload);
    if (!scenePrepared.ok) {
      window.alert(`Действие нельзя выполнить:
• ${formatSceneTargetingBlockers(scenePrepared.evaluated)}`);
      syncCombatTargetingPreview(root);
      return;
    }
    Object.assign(payload, scenePrepared.payload);
    if (payload.monster_action_id) {
      await executeMonsterAction(root, callbacks, payload);
      return;
    }
    const spellTargets = safeArray(payload.multi_targets);
    if (payload.event_type === "spell" && String(payload.spell_mode || "").toLowerCase() === "save") {
      if (spellTargets.length > 1 || (payload.spell_area_shape && payload.spell_area_shape !== "single")) {
        if (!spellTargets.length) { window.alert("Для области заклинания выбери хотя бы одну цель."); return; }
        invokeResolvedSpellSaveMulti(callbacks, payload);
        return;
      }
      if (!payload.target_entry_id && !spellTargets.length) {
        window.alert("Для заклинания со спасброском выбери цель.");
        return;
      }
      if (!payload.target_entry_id && spellTargets[0]) {
        Object.assign(payload, normalizePayloadTarget(spellTargets[0], payload));
      }
      if (safeNumber(payload.save_dc, 0) <= 0) {
        window.alert("У заклинания не задана Сл спасброска.");
        return;
      }
      invokeResolvedSpellSave(callbacks, payload);
      return;
    }
    if (payload.event_type === "spell" && String(payload.spell_mode || "").toLowerCase() === "attack" && spellTargets.length > 1) {
      invokeResolvedMultiSpellAttack(callbacks, payload);
      return;
    }
    if (payload.event_type === "attack" && Math.max(1, safeNumber(payload.attack_count, 1)) > 1) {
      invokeResolvedAttackSequence(callbacks, payload);
      return;
    }
    if (payload.event_type === "attack" || (payload.event_type === "spell" && String(payload.spell_mode || "").toLowerCase() === "attack")) {
      if (!payload.target_entry_id && spellTargets[0]) Object.assign(payload, normalizePayloadTarget(spellTargets[0], payload));
      invokeResolvedAttack(callbacks, payload);
      return;
    }
    if (payload.event_type === "damage" && payload.target_entry_id && payload.damage > 0) {
      invoke(callbacks, "onDamage", { entryId: payload.target_entry_id, delta: payload.damage });
    }
    if (payload.event_type === "heal" && payload.target_entry_id && payload.damage > 0) {
      invoke(callbacks, "onHeal", { entryId: payload.target_entry_id, delta: payload.damage });
    }
    if (payload.turn_resource && payload.turn_resource !== "none" && payload.entry_id) {
      invoke(callbacks, "onSpendTurnResource", {
        entryId: payload.entry_id,
        resource: payload.turn_resource,
        actionType: payload.action_type || payload.event_type,
        amount: payload.turn_resource === "movement" ? safeNumber(payload.movement_cost, 0) : 1,
      });
    }
    invoke(callbacks, "onRoll", payload);
    return;
  }
  if (action === "damage") {
    invoke(callbacks, "onDamage", { entryId, delta: getDelta(root, entryId) });
    return;
  }
  if (action === "heal") {
    invoke(callbacks, "onHeal", { entryId, delta: getDelta(root, entryId) });
    return;
  }
  if (action === "save-combatant") {
    invoke(callbacks, "onSaveCombatant", { entryId, patch: getCombatantPatch(root, entryId) });
    return;
  }
  if (action === "remove-entry") invoke(callbacks, "onRemoveEntry", { entryId });
}


function updateMultiTargetCount(root) {
  const checked = Array.from(root.querySelectorAll("[data-combat-multi-target-checkbox]:checked"));
  root.querySelectorAll("[data-combat-multi-target-row]").forEach((row) => row.classList.toggle("is-selected", Boolean(row.querySelector("[data-combat-multi-target-checkbox]:checked"))));
  const counter = root.querySelector("[data-combat-target-count]");
  if (counter) counter.textContent = `Выбрано: ${checked.length}`;
  const maxInput = root.querySelector('[data-combat-roll-field="spell_max_targets"]');
  const maxTargets = Math.max(1, safeNumber(maxInput?.value, 99));
  if (checked.length > maxTargets) {
    const overflow = checked.slice(maxTargets);
    overflow.forEach((input) => { input.checked = false; input.closest("[data-combat-multi-target-row]")?.classList.remove("is-selected"); });
    if (counter) counter.textContent = `Выбрано: ${maxTargets} (лимит)`;
  }
}

function bindMultiTargetControls(root) {
  if (!root || root.dataset.boundMultiTargets === "1") return;
  root.dataset.boundMultiTargets = "1";
  root.addEventListener("change", (event) => {
    const input = event.target?.closest?.("[data-combat-multi-target-checkbox]");
    if (!input) return;
    updateMultiTargetCount(root);
    syncCombatTargetingPreview(root);
  });
  updateMultiTargetCount(root);
  syncCombatTargetingPreview(root);
}


function bindCombatPlayerUi(root) {
  if (!root || root.dataset.boundCombatPlayerUi === "1") return;
  root.dataset.boundCombatPlayerUi = "1";

  root.addEventListener("change", (event) => {
    const field = event.target?.closest?.('[data-combat-roll-field="actor_entry_id"], [data-combat-roll-field="target_entry_id"], [data-combat-roll-field="turn_resource"]');
    if (!field) return;
    syncComposerVisibleSummary(root);
  });

  // Portal подсказки живёт вне root, поэтому обработчики закрытия привязываются
  // непосредственно к нему в bindCombatMechanicPortal().
  ensureCombatMechanicsGlossary().catch(() => {});
  syncComposerVisibleSummary(root);
}

export function bindCombatModule(root, callbacks = {}) {
  if (!root) return;
  hydrateCombatSceneRuntimeModel(root);
  bindComposerModeControls(root);
  bindAttackPresetControls(root);
  bindAttackSequenceControls(root);
  bindMultiTargetControls(root);
  bindSpellPresetControls(root);
  bindCombatPlayerUi(root);

  // Делегирование вместо обработчика на каждой карточке. Это переживает
  // локальные DOM-обновления и гарантирует, что клик по иконке/тексту внутри
  // кнопки попадёт в один и тот же обработчик.
  root.__combatCallbacks = callbacks;
  if (root.dataset.boundCombatDelegation !== "1") {
    root.dataset.boundCombatDelegation = "1";
    root.addEventListener("toggle", (event) => {
      if (event.target.matches?.('details[name="room-turn"]') && !event.target.open) {
        root.querySelectorAll(`[data-turn-panel="${event.target.dataset.battleDisclosure}"]`).forEach(b=>b.setAttribute("aria-expanded","false"));
      }
      if (event.target.matches?.("[data-combat-targeting-disclosure]")) syncCombatTargetingPreview(root);
    }, true);
    root.addEventListener("click", (event) => {
      const control = event.target instanceof Element ? event.target.closest("[data-combat-action]") : null;
      if (!control || !root.contains(control)) return;
      event.preventDefault();
      Promise.resolve(handleCombatAction(root, control, root.__combatCallbacks || {})).catch((error) => {
        console.error("[combat] Ошибка обработки действия:", error);
      });
    });
  }

  const actionType = root.querySelector('[data-combat-roll-field="action_type"]')?.value || "attack";
  const resource = root.querySelector('[data-combat-roll-field="turn_resource"]')?.value || "action";
  syncResourcePickerState(root, resource);
  syncActionCardState(root, actionType);
  syncComposerVisibleSummary(root);
  syncCombatTargetingPreview(root);
}

export function mountCombatModule(root, options = {}) {
  if (!root) return;
  root.__combatState = normalizeCombatState(options.combat);
  root.innerHTML = renderCombatModule(options);
  bindCombatModule(root, options.callbacks || {});
}
