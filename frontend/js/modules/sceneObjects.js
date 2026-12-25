// Dimensions are cells, height is in feet. The server validates every placement.
const presets = {
  crate:["Ящик",1,1,3,"half",false],
  barrel:["Бочка",1,1,3,"half",false],
  table:["Стол",2,1,3,"half",false],
  tree:["Дерево",1,1,20,"three_quarters",true],
  rock:["Камень",2,2,8,"full",true],
};
const art = {
  crate:`<rect x="6" y="6" width="88" height="88" fill="#604028" rx="6"/>
    <path d="M12 30H88M12 50H88M12 70H88" stroke="#38271a"/>
    <path d="M12 12H88V88H12Z M12 12L88 88M12 88L88 12" stroke="#d59553" stroke-width="8" fill="none"/>
    <path d="M8 24V8H24 M76 8H92V24 M8 76V92H24 M76 92H92V76" stroke="#f2d89e" stroke-width="6" fill="none"/>`,
  barrel:`<circle cx="50" cy="50" r="44" fill="#53341e" stroke="#c3b39c" stroke-width="7"/>
    <circle cx="50" cy="50" r="35" fill="#ae7341" stroke="#352818"/>
    <path d="M21 32H79M15 50H85M21 68H79" stroke="#593720" stroke-width="4"/>
    <circle cx="65" cy="41" r="6" fill="#724021" stroke="#eac88a"/>`,
  table:`<rect x="3" y="9" width="94" height="82" fill="#8a5129" stroke="#edba70" rx="5"/>
    <path d="M5 31H95M5 51H95M5 71H95" stroke="#513018"/>
    <path d="M20 17L51 25 46 69 14 61Z" fill="#efd5a1" stroke="#775534"/>
    <path d="M24 32L42 37M22 43L38 47" stroke="#98713d"/>
    <ellipse cx="76" cy="62" rx="12" ry="19" fill="#6c4030" stroke="#d7bb8e"/>`,
  tree:`<path d="M48 4L69 14 76 25 95 38 90 61 74 75 58 94 32 87 7 68 13 43 7 27 31 16Z" fill="#204b37" stroke="#aac986"/>
    <path d="M48 20L65 32 81 39 70 56 65 73 43 69 27 78 22 51 35 42 27 30Z" fill="#47845a" stroke="#78b575"/>
    <path d="M33 39L49 28 68 44 48 53Z" fill="#9bbc6f" stroke="none"/>`,
  rock:`<path d="M6 57L21 23 48 9 80 20 95 54 74 85 40 93 13 78Z" fill="#535d69" stroke="#c5cccb"/>
    <path d="M6 57L31 50 48 9 80 20 62 52 42 76 13 78Z" fill="#89929a" stroke="#b3babd"/>
    <path d="M21 23L48 9 31 50 6 57Z" fill="#c2c7c3" stroke="none"/>
    <path d="M42 76L74 85 62 52 95 54" fill="#373e4c" stroke="#68727b"/>`,
};
// Геометрия занятых клеток объектов сцены; используется для отображения и ограничений движения.
export function solidTiles(objects=[]) {
  return objects.filter(o=>o.blocks_movement).flatMap(o=>Array.from({length:o.width*o.depth},
    (_,n)=>[o.x+n%o.width,o.y+Math.floor(n/o.width)]));
}
export function objectLayer(grid, objects=grid?.objects || []) {
  if (!grid) return "";
  const sx=100*grid.grid_size_ft/grid.width, sy=100*grid.grid_size_ft/grid.height;
  return objects.map((o,i)=>`<g class="scene-prop" data-prop-index="${i}" data-prop="${o.kind}" transform="translate(${sx*(o.x-.5)} ${sy*(o.y-.5)}) scale(${sx*o.width/100} ${sy*o.depth/100})">
    <title>${presets[o.kind][0]} · ${o.width} × ${o.depth} · ${o.height} фт.</title>
    <rect x="1" y="1" width="98" height="98" rx="8" fill="#08131770" stroke="${o.blocks_movement?"#dcb581":"#7bbeb8"}" stroke-width="1" vector-effect="non-scaling-stroke"/>
    <g stroke-width="3" stroke-linejoin="round">${art[o.kind]}</g>
  </g>`).join("");
}

export function objectOptions(objects=[]) {
  return `<optgroup label="Объекты">
    ${Object.entries(presets).map(([id,[label]])=>`<option value="prop-${id}">${label}</option>`).join("")}
    <option value="prop-remove">Удалить по клетке</option>
    ${objects.map((o,i)=>`<option value="prop-edit-${i}">Изменить · ${presets[o.kind][0]} (${o.x}, ${o.y})</option>`).join("")}
  </optgroup>`;
}
export const objectForm = `<div data-prop-form hidden>
  <div class="prop-dimensions">
    <label>Ширина<input data-prop-field="width" type="number" min="1" max="8"></label>
    <label>Глубина<input data-prop-field="depth" type="number" min="1" max="8"></label>
    <label>Высота, фт.<input data-prop-field="height" type="number" min="1" max="100"></label>
  </div>
  <label>Укрытие<select data-prop-field="cover">
    <option value="none">Нет</option><option value="half">Половина · +2</option>
    <option value="three_quarters">Три четверти · +5</option><option value="full">Полное</option>
  </select></label>
  <label><input data-prop-field="blocks_movement" type="checkbox">Перекрывает проход</label>
  <label><input data-prop-field="blocks_vision" type="checkbox">Заслоняет обзор</label>
  <output></output><button type="button" class="btn" data-prop-save hidden>Сохранить на месте</button>
</div>`;

// Обработчики редактирования объектов сцены; состояние редактора принадлежит родительскому модулю.
export function bindObjects(map, terrain, help, grid, save) {
  const panel=terrain.closest(".shared-light-tools");
  const form=panel.querySelector("[data-prop-form]");
  const fields=Array.from(form.querySelectorAll("[data-prop-field]"));
  const objects=grid.objects || [];
  const svg=map.querySelector(".master-runtime-scene-geometry-svg");
  const preview=document.createElementNS("http://www.w3.org/2000/svg","g");
  preview.classList.add("prop-preview");
  svg.append(preview);
  let kind, editing=-1;
  const apply=form.querySelector("[data-prop-save]");
  function indexAt(x,y) {
    return objects.findIndex(o=>x>=o.x && x<o.x+o.width && y>=o.y && y<o.y+o.depth);
  }
  map.addEventListener("click",event=>{
    if (terrain.disabled || !terrain.querySelector('optgroup[label="Объекты"]') || terrain.value || !terrain.closest("details").open) return;
    event.stopImmediatePropagation();
    const box=map.getBoundingClientRect();
    const i=indexAt(Math.round((event.clientX-box.left)*grid.width/box.width/grid.grid_size_ft),
                    Math.round((event.clientY-box.top)*grid.height/box.height/grid.grid_size_ft));
    if (i<0) {help.textContent="Выберите существующий объект или добавьте новый из списка.";return;}
    terrain.value="prop-edit-"+i;
    terrain.dispatchEvent(new Event("change"));
  },true);
  apply.onclick=async()=>{
    if (editing<0 || terrain.disabled) return;
    const old=objects[editing];
    const next=place(old.x+","+old.y);
    if (!next) return;
    apply.disabled=true;
    try {await save(next);} finally {apply.disabled=false;}
  };
  function read(x,y) {
    const obj={kind,x,y};
    for (const field of fields) {
      if (!field.checkValidity() || field.value==="") return null;
      obj[field.dataset.propField]=field.type==="checkbox"?field.checked:field.type==="number"?field.valueAsNumber:field.value;
    }
    return obj;
  }
  function valid(o) {
    if (!o) return "Укажите размеры в клетках от 1 до 8 и высоту от 1 до 100 фт.";
    if ((o.x+o.width-1)*grid.grid_size_ft>grid.width || (o.y+o.depth-1)*grid.grid_size_ft>grid.height) return "Объект выходит за границы карты.";
    if (objects.some((v,i)=>i!==editing && v.x<o.x+o.width && o.x<v.x+v.width && v.y<o.y+o.depth && o.y<v.y+v.depth)) return "Здесь уже есть объект.";
    return "";
  }
  function describe() {
    const o=read(0,0);
    form.querySelector("output").textContent=o?
      `${o.width*grid.grid_size_ft} × ${o.depth*grid.grid_size_ft} фт. · ${o.blocks_movement?"проход закрыт":"проход открыт"}${o.blocks_vision && o.height<5?" · ниже уровня глаз":""}` : valid(o);
    preview.replaceChildren();
  }
  form.addEventListener("input",describe);
  terrain.addEventListener("change",()=>{
    preview.replaceChildren();
    form.hidden=true;
    svg.querySelector(".prop-selected")?.classList.remove("prop-selected");
    const value=terrain.value;
    if (!value.startsWith("prop-")) return;
    if (value==="prop-remove") {help.textContent="Выберите клетку объекта для удаления.";return;}
    editing=value.startsWith("prop-edit-") ? Number(value.slice(10)) : -1;
    const old=objects[editing];
    apply.hidden=!old;
    if (old) svg.querySelector(`[data-prop-index="${editing}"]`)?.classList.add("prop-selected");
    kind=old?.kind || value.slice(5);
    const [,width,depth,height,cover,blocks_vision]=presets[kind];
    const source=old || {width,depth,height,cover,blocks_vision,blocks_movement:true};
    for (const field of fields) field[field.type==="checkbox"?"checked":"value"]=source[field.dataset.propField];
    form.hidden=false;
    describe();
    help.textContent=old?"Сохраните свойства здесь или нажмите на новую клетку для переноса.":"Укажите верхнюю левую клетку. Ширина и глубина задаются в клетках.";
  });
  map.addEventListener("pointermove",e=>{
    if (form.hidden || terrain.disabled) return;
    const r=map.getBoundingClientRect();
    const o=read(Math.round((e.clientX-r.left)*grid.width/r.width/grid.grid_size_ft),
                 Math.round((e.clientY-r.top)*grid.height/r.height/grid.grid_size_ft));
    preview.innerHTML=o?objectLayer(grid,[o]):"";
    preview.classList.toggle("invalid",!!valid(o));
  });
  map.addEventListener("pointerleave",()=>preview.replaceChildren());
  return place;
  function place(key) {
    const [x,y]=key.split(",").map(Number);
    const next=objects.slice();
    if (terrain.value==="prop-remove") {
      const index=indexAt(x,y);
      if (index<0) {help.textContent="На этой клетке нет объекта.";return null;}
      next.splice(index,1);
    } else {
      const o=read(x,y), problem=valid(o);
      if (problem) {help.textContent=problem;return null;}
      if (editing>=0) next[editing]=o;
      else next.push(o);
    }
    return next;
  };
}
