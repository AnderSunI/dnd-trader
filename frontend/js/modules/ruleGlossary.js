// Glossary for 5e14 descriptions. No game state is derived from prose.
const terms = [
  ["advantage", /с преимуществом/, "Преимущество", "Бросьте два к20 и возьмите больший результат. Если есть и помеха, бросьте один к20.", "#87dc92", "M3 14 12 5 21 14M6 19 12 13 18 19"],
  ["disadvantage", /с помехой/, "Помеха", "Бросьте два к20 и возьмите меньший результат. Преимущество и помеха взаимно отменяются.", "#ff9287", "M3 10 12 19 21 10M6 5 12 11 18 5"],
  ["save", /спасброс(?:ок|ке|ка|ки|ком|ков|ку)(?: (?:Силы|Ловкости|Телосложения|Интеллекта|Мудрости|Харизмы))?/, "Спасбросок", "Бросьте к20 и добавьте модификатор указанной характеристики и применимые бонусы. Результат не ниже сложности означает успех.", "#8cd9ec", "M12 2 21 5V11Q21 17 12 22Q3 17 3 11V5ZM8 11 11 14 16 8"],
  ["cold", /(?<=урон[а-яё]? )холодом/, "Урон холодом", "Сопротивление холоду уменьшает этот урон вдвое. Сам по себе холод не снижает скорость.", "#82dfff", "M12 2V22M3 7 21 17M3 17 21 7M9 4 12 7 15 4M9 20 12 17 15 20M3 11 7 9 7 5M17 19V15L21 13M3 13 7 15V19M17 5V9L21 11"],
  ["fire", /(?<=урон[а-яё]? )огн[её]м/, "Урон огнём", "Сопротивление огню уменьшает этот урон вдвое. Поджог требует отдельного указания в эффекте.", "#ffac68", "M12 22C1 21 3 10 7 8Q6 13 10 13Q15 9 12 2C25 12 21 21 12 22ZM11 21Q8 18 13 15L15 20"],
  ["necrotic", /некротической энергией/, "Некротический урон", "Отдельный тип урона. Максимум хитов снижается, только если это прямо указано в описании.", "#dca4ff", "M7 21V17Q1 15 3 8C5 0 19 0 21 8Q23 15 17 17V21ZM7 10 10 12H7ZM17 10 14 12H17ZM12 18V21"],
  ["prone", /ничком|сбит(?:а|о|ы)? с ног/, "Сбит с ног", "Чтобы встать, потратьте половину скорости. Ваши атаки совершаются с помехой. Атаки по вам с расстояния до 5 футов включительно получают преимущество, остальные — помеху.", "#f5b27a", "M2 21H22M8 16 15 14 21 17M15 14 18 9 22 11M10 16 13 19M3 14a2 2 0 1 0 4 0a2 2 0 1 0-4 0M10 2V11M6 7 10 11 14 7"],
  ["incapacitated", /недееспособн(?:ым|ой|ое|ая|ый|ые|ыми|а|о|ы)?/, "Недееспособность", "Нельзя совершать действия, бонусные действия и реакции. Концентрация прерывается.", "#e7a3b6", "M4 4 20 20M4 20 20 4M12 2a10 10 0 1 0 .01 0"],
  ["die", /\d{1,3}[кd](?:100|20|12|10|8|6|4)/, "Кубы", "", "#f2cd88", "M12 2 22 8V17L12 22 2 17V8ZM2 8 12 13 22 8M12 13V22M7 5 17 10"],
];
const matcher = new RegExp("(?<![\\p{L}\\d])(?:" + terms.map(t => "(" + t[1].source + ")").join("|") + ")(?![\\p{L}\\d])", "giu");

export function ruleText(value, escape) {
  const text = String(value ?? "");
  let html = "", cursor = 0;
  for (const match of text.matchAll(matcher)) {
    const [key,,,, color, path] = terms[match.slice(1).findIndex(part => part !== undefined)];
    html += escape(text.slice(cursor, match.index));
    html += '<button type="button" class="rule-word" data-rule="' + key + '" style="--ink:' + color + '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>' + escape(match[0]) + '</button>';
    cursor = match.index + match[0].length;
  }
  return html + escape(text.slice(cursor));
}

let active, pinned, timer, hover;
const tip = document.createElement("div");
tip.id = "rule-gloss";
tip.setAttribute("role", "tooltip");
tip.setAttribute("popover", "manual");
function close() {
  clearTimeout(timer);
  clearTimeout(hover);
  active?.removeAttribute("aria-describedby");
  active = pinned = null;
  tip.remove();
}
function show(button) {
  clearTimeout(timer);
  clearTimeout(hover);
  if (active === button) return;
  close();
  active = button;
  const [key,, title, description, color] = terms.find(t => t[0] === button.dataset.rule);
  const heading = document.createElement("strong");
  heading.append(button.firstChild.cloneNode(true), key === "die" ? button.textContent : title);
  let body = description;
  if (key === "die") {
    const [n, sides] = button.textContent.split(/[кd]/i).map(Number);
    body = "Число кубов — " + n + ". Граней у каждого — " + sides + ". Сумма без модификаторов — от " + n + " до " + n*sides + ".";
  }
  tip.replaceChildren(heading, body);
  tip.style.setProperty("--ink", color);
  (button.closest("dialog") || document.body).append(tip);
  tip.showPopover?.();
  button.setAttribute("aria-describedby", tip.id);
  positionTip();
}
function positionTip() {
  const r = active.getBoundingClientRect();
  if (!active.isConnected || r.bottom <= 0 || r.top >= innerHeight) return close();
  const x = Math.min(innerWidth - tip.offsetWidth - 12, r.left + (r.width - tip.offsetWidth)/2);
  tip.style.left = Math.max(12, x) + "px";
  tip.style.top = Math.max(8, r.top > tip.offsetHeight + 18 ? r.top - tip.offsetHeight - 8 : Math.min(r.bottom + 8, innerHeight - tip.offsetHeight - 8)) + "px";
}
const word = e => e.target.closest?.("button.rule-word");
document.addEventListener("close", e => {
  if (active && e.target.contains(active)) close();
}, true);
document.addEventListener("pointerover", e => {
  if (tip.contains(e.target)) clearTimeout(timer);
  clearTimeout(hover);
  const button = word(e);
  if (!pinned && e.pointerType === "mouse" && button) {
    if (active === button) clearTimeout(timer);
    else hover = setTimeout(() => {
      if (button.isConnected && button.matches(":hover")) show(button);
    }, 140);
  }
});
document.addEventListener("pointerout", e => {
  clearTimeout(hover);
  if (!pinned && active && (active.contains(e.target) || tip.contains(e.target))) {
    clearTimeout(timer);
    timer = setTimeout(close, 180);
  }
});
document.addEventListener("focusin", e => {
  if (word(e) && word(e).matches(":focus-visible")) show(word(e));
  else if (active && !word(e)) close();
});
document.addEventListener("click", e => {
  if (tip.contains(e.target)) return;
  const button = word(e);
  if (!button || pinned === button) return close();
  show(button);
  pinned = button;
});
document.addEventListener("keydown", e => {
  if (active && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
}, true);
window.addEventListener("scroll", () => { if (active) positionTip(); }, true);
window.addEventListener("resize", close);
