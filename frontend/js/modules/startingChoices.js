// PHB 2014. Only explicit grants, never infer ownership from a spell mention.
const origins = {
  "race-81-human": ["medium","Общий",1], "race-79-elf":["medium","Общий,Эльфийский"],
  "race-78-dwarf":["medium","Общий,Дварфийский"],"race-83-gnome":["small","Общий,Гномий"],
  "race-80-halfling":["small","Общий,Полуросличий"],"race-82-dragonborn":["medium","Общий,Драконий"],
  "race-84-half-elf":["medium","Общий,Эльфийский",1],"race-85-half-orc":["medium","Общий,Орочий"],
  "race-86-tiefling":["medium","Общий,Инфернальный"],"race-223-custom-lineage":["small|medium","Общий",1]
};
export const languages = "Общий,Великаний,Гномий,Гоблинский,Дварфийский,Орочий,Полуросличий,Эльфийский,Драконий,Инфернальный,Небесный,Первичный,Сильван,Глубинная речь,Подземный,Язык Бездны".split(",");
export function lineageChoices(g) {
  const race=g.raceGuide, bg=g.backgroundGuide;
  const [size,fixed="",n=0]=origins[race?.id] || [];
  const slots=[], notes=[];
  const known=fixed.split(",").filter(Boolean);
  for(let i=0;i<n;i++) slots.push(race.label);
  if (!size && race) notes.push(race.raw?.languages?.raw || "Языки расы уточните у мастера.");
  if(g.subraceGuide?.id==="vysshiy_elf") slots.push(g.subraceGuide.label);
  if(g.classGuide?.id==="druid") known.push("Друидический");
  if(g.classGuide?.id==="rogue") known.push("Воровской жаргон");
  const text=(bg?.raw?.languages || []).join(", ");
  if (/^(один|два) (любой |языка? )?(на ваш|на|по вашему) выбор(у)?( |$)/i.test(text)) {
    slots.push(bg.label);
    if(/^два/i.test(text)) slots.push(bg.label);
  } else if(languages.includes(text)) known.push(text);
  else if(text) notes.push(bg.label+" · "+text);
  return {known:[...new Set(known)],slots,notes,sizes:size?.split("|")};
}

const simple="club dagger greatclub handaxe javelin light_hammer mace quarterstaff sickle spear light_crossbow dart shortbow sling".split(" ");
const melee=simple.slice(0,10);
const martial="battleaxe flail glaive greataxe greatsword halberd lance longsword maul morningstar pike rapier scimitar shortsword trident war_pick warhammer whip blowgun hand_crossbow heavy_crossbow longbow net".split(" ");
const pack=["Набор","dungeoneers_pack","explorers_pack"];
const symbol=["Священный символ","holy_symbol_amulet","emblem","reliquary"];
export const kits={
  cleric:{fixed:["shield"],choices:[
    ["Оружие","mace","warhammer"],["Доспех","scale_mail","leather","chain_mail"],
    ["Арбалет с болтами или простое оружие","light_crossbow+crossbow_bolts",...simple],
    ["Набор","priests_pack","explorers_pack"],symbol]},
  monk:{fixed:["dart:10"],choices:[["Оружие","shortsword",...simple],pack]},
  paladin:{fixed:["chain_mail"],choices:[["Воинское оружие",...martial],["Щит или второе оружие","shield",...martial],["Метательные копья или простое оружие ближнего боя","javelin:5",...melee],["Набор","priests_pack","explorers_pack"],symbol]},
  ranger:{fixed:["longbow","arrows","@Колчан"],choices:[["Доспех","scale_mail","leather"],["Пара оружия","shortsword:2","@Два простых оружия ближнего боя"],pack]}
};
export const rangerWeapons=melee;
export const backgrounds={
  background_soldat:{fixed:["@Знак отличия","common_clothes","@Поясной кошель"],choices:[["Трофей","dagger","@Сломанный клинок","@Кусок знамени"],["Игра","dice_set","playing_card_set"]]},
  background_mudrets:{fixed:["ink","quill","@Небольшой нож","@Письмо с вопросом","common_clothes","@Поясной кошель"],choices:[]},
  background_prisluzhnik:{fixed:["@Благовония:5","robes","common_clothes","@Поясной кошель"],choices:[symbol,["Для молитвы","@Молитвенник","@Молитвенный барабан"]]}
};
const grants={
  domen_zhizni:[[1,"bless","cure-wounds"],[3,"lesser-restoration","spiritual-weapon"],[5,"beacon-of-hope","revivify"],[7,"death-ward","guardian-of-faith"],[9,"mass-cure-wounds","raise-dead"]],
  klyatva_mesti:[[3,"bane","hunter-s-mark"],[5,"hold-person","misty-step"],[9,"haste","protection-from-energy"],[13,"banishment","dimension-door"],[17,"hold-monster","scrying"]],
  temnyy_elf_drou:[[1,"dancing-lights"],[3,"faerie-fire"],[5,"darkness"]],
  "race-86-tiefling":[[1,"thaumaturgy"],[3,"hellish-rebuke"],[5,"darkness"]]
};
export function grantedSpells(g,level) {
  const result=new Map();
  for(const guide of [g.subclassGuide,g.raceGuide,g.subraceGuide,g.backgroundGuide]){
    for(const [at,...ids] of grants[guide?.id]||[]) if(level>=at) for(const id of ids) result.set("spell-"+id,guide.label);
  }
  return result;
}
