import { findRule } from "./ruleTerms.js";
export { SKILL_LABELS, SKILL_BASE_STATS, skillLabel, skillText, ruleLabel, ruleText, confirmedDamageTypes } from "./ruleTerms.js";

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
export function closeRulesIn(container) {
  if (active && container?.contains(active)) close();
}

function show(button) {
  clearTimeout(timer);
  clearTimeout(hover);
  if (active === button) return;
  close();
  active = button;
  const [key,, title, description, color] = findRule(button.dataset.rule);
  const heading = document.createElement("strong");
  heading.append(button.firstChild.cloneNode(true), key === "die" ? button.textContent : title);
  let body = description;
  if (button.dataset.ability) {
    const ability = findRule(button.dataset.ability)[2];
    const bonus = button.dataset.bonus;
    body = ability + (bonus ? " · 1к20 " + bonus : "") + ". " + description;
  }
  const cell = button.closest(".bestiari-ref-ability-grid > div");
  if (cell) {
    const score = cell.querySelector("strong")?.textContent;
    const modifier = cell.querySelector("small")?.textContent;
    if (score && modifier) body = `Значение ${score}, модификатор ${modifier}. ${description}`;
  }
  if (key === "die") {
    const [n, sides] = button.textContent.split(/[кd]/i).map(Number);
    body = "Число кубов — " + n + ". Граней у каждого — " + sides + ". Сумма без модификаторов — от " + n + " до " + n*sides + ".";
  }
  tip.replaceChildren(heading, body);
  tip.dataset.rule = key;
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
