// Chronology supplements existing lore IDs. Years use the Dalereckoning calendar.
const era = "https://forgottenrealms.fandom.com/wiki/Era_of_Upheaval";
export const realmHistory = new Map([
  ["lore-karsus-folly", {
    year: -339, kind: "Катастрофа", participants: ["Карсус", "Мистрил"],
    cause: "Карсус попытался завладеть силой богини магии Мистрил.",
    result: "Плетение перестало поддерживать магию. Летающие города Нетерила рухнули, империя распалась.",
    sources: ["https://forgottenrealms.fandom.com/wiki/Karsus%27s_Folly"]
  }],
  ["lore-time-of-troubles", {
    year: 1358, kind: "Конфликт богов", participants: ["Ао", "Бэйн", "Миркул"],
    cause: "Бэйн и Миркул похитили у Ао Скрижали Судьбы.",
    result: "Ао низверг богов в мир смертных. Их распри развернулись на самом Ториле.",
    sources: [era, "https://forgottenrealms.fandom.com/wiki/Ao"]
  }],
  ["lore-spellplague", {
    year: 1385, start: true, kind: "Катастрофа", participants: ["Мистра", "Сирик", "Шар"],
    cause: "Сирик при помощи Шар убил Мистру, богиню магии.",
    result: "Плетение разрушилось. Магия стала непредсказуемой, а катастрофа затронула и Торил, и Абеир.",
    sources: [era]
  }],
  ["lore-second-sundering", {
    year: 1482, start: true, kind: "Переходный период", participants: ["Ао"],
    cause: "Ао начал восстанавливать порядок, нарушенный Магической Чумой.",
    result: "Торил и Абеир вновь разделились. Изменились границы земель и влияние богов.",
    sources: [era]
  }]
]);
