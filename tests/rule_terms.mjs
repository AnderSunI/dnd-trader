// Run from the repository root with node tests/rule_terms.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const source = readFileSync("frontend/js/modules/ruleTerms.js");
const { SKILL_LABELS, SKILL_BASE_STATS, skillLabel, skillText, ruleLabel, findRule, ruleText, confirmedDamageTypes, terms } = await import("data:text/javascript;base64," + source.toString("base64"));
const { entries } = JSON.parse(readFileSync("frontend/static/data/spells_bestiari_preview.json"));
const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const seen = new Set();
function check(text) {
  const html = ruleText(text, escape);
  assert.equal(html.replace(/<[^>]*>/g, ""), escape(text));
  const keys = [...html.matchAll(/data-rule="([^"]+)"/g)].map(m => m[1]);
  keys.forEach(key => seen.add(key));
  return keys;
}
for (const x of entries) {
  for (const line of [...x.body, ...x.full_description, x.spell_data.casting_time, x.spell_data.duration]) {
    if (typeof line === "string") check(line);
  }
}
function damage(title) {
  const spell = entries.find(x => x.title === title);
  return confirmedDamageTypes(spell.mechanics.damage_types, spell.body).sort();
}
assert.deepEqual(damage("Молния"), ["lightning"]);
assert.deepEqual(damage("Ведьмин снаряд"), ["lightning"]);
assert.deepEqual(damage("Безмолвный образ"), []);
assert.deepEqual(damage("Божественное благоволение"), ["radiant"]);
assert.deepEqual(damage("Цветной шарик"), ["acid","cold","fire","lightning","poison","thunder"]);
assert.deepEqual(check("В течение действия заклинания разряд выглядел ярко."), []);
assert.deepEqual(check("1 бонусное действие"), ["bonus"]);
assert.deepEqual(check("Схвачен. Потратьте 2 очка ки."), ["grappled","ki"]);
assert.deepEqual(check("<img> 2к10 урона огнём"), ["die","fire"]);
assert.deepEqual(check("с преимуществом, с помехой"), ["advantage","disadvantage"]);
assert.deepEqual(check("Урон ядом. Отравлен."), ["poison","poisoned"]);
assert.equal(new Set(terms.map(t => t[0])).size, terms.length);
console.log(entries.length, "spells checked,", seen.size, "distinct terms exercised");

const classes = JSON.parse(readFileSync("frontend/static/data/classes_bestiari_preview.json")).entries;
const labels = [...classes.map(x => x.title), "str","dex","con","int","wis","cha",
  "КД","Хиты","Скорость","Инициатива","Опасность","Бонус мастерства","Опыт"];
const icons = new Set();
for (const label of labels) {
  const html = ruleLabel(label, escape);
  const id = html.match(/data-rule="([^"]+)"/)?.[1];
  assert.ok(id && findRule(id)?.[3], label);
  icons.add(findRule(id)[5]);
}
assert.equal(icons.size, labels.length);
assert.equal(ruleLabel("<unknown>", escape), "&lt;unknown&gt;");
assert.deepEqual(check("Сила воли. Урон силовым полем."), ["force"]);
console.log(labels.length, "class and stat labels checked");

assert.equal(Object.keys(SKILL_LABELS).length, 18);
assert.equal(SKILL_BASE_STATS.medicine, "wis");
for (const [id,label] of Object.entries(SKILL_LABELS)) {
  const html = skillText(label,escape);
  assert.ok(html.includes('data-rule="' + id + '"'), label);
  assert.ok(html.includes('data-ability="' + SKILL_BASE_STATS[id] + '"'));
  assert.ok(!html.includes("data-bonus"));
  assert.ok(findRule(id)[3]);
}
assert.match(skillText("Медицина +5, Ловкость рук −1",escape), /data-bonus="\+5".*data-bonus="−1"/);
assert.match(skillLabel("medicine", escape, "+3","int"), /data-ability="int"/);
assert.equal(skillText("Предыстория <b>", escape),"Предыстория &lt;b&gt;");
console.log("18 skills checked");
