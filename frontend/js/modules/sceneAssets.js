// The shared scene keeps a version key, never the bitmap, in combat snapshots.
let currentTexture;
async function paint(board, url, headers) {
  if (currentTexture?.key !== url) {
    if (currentTexture?.blob) URL.revokeObjectURL(currentTexture.blob);
    currentTexture = null;
  }
  if (!url || !board) return;
  if (!currentTexture) {
    const texture = {key:url};
    texture.ready = fetch(url,{headers}).then(async response=>{
      if (!response.ok) throw new Error("Не удалось загрузить фон карты");
      const data = await response.blob();
      if (texture === currentTexture) texture.blob = URL.createObjectURL(data);
    });
    currentTexture = texture;
  }
  const texture = currentTexture;
  try {
    await texture.ready;
    if (board.isConnected && texture === currentTexture) {
      board.style.backgroundImage = `linear-gradient(#07152420,#03111838),url("${texture.blob}")`;
      board.style.backgroundSize = "100% 100%";
      board.classList.add("custom-backdrop");
    }
  } catch (error) {
    if (texture === currentTexture) currentTexture = null;
    throw error;
  }
}

async function prepareRaster(file) {
  if (!file || !["image/png","image/jpeg","image/webp"].includes(file.type) || file.size>32*1024*1024)
    throw new Error("Выберите PNG, JPEG или WebP до 32 МБ");
  const source = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1,4096/source.width,4096/source.height,Math.sqrt(12000000/(source.width*source.height)));
    canvas.width = Math.floor(source.width*scale);
    canvas.height = Math.floor(source.height*scale);
    canvas.getContext("2d").drawImage(source,0,0,canvas.width,canvas.height);
  } finally {source.close();}
  const blob = await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
  if (!blob || blob.size>16*1024*1024) throw new Error("Карта после обработки больше 16 МБ. Уменьшите разрешение.");
  return {blob,ratio:canvas.height/canvas.width};
}

// Подключение выбора изображений сцены и преобразование ввода в данные редактора.
export function bindSceneAssets({root,table,headers,save,notify,search}) {
  const state = table.sharedCombat;
  const grid = state.scene_grid;
  const url = `/gm/tables/${encodeURIComponent(table.sharedCombatId)}/map-image`;
  const board = root.querySelector(".shared-combat-map .master-runtime-scene-map");
  paint(board,state.map_image ? url+"?version="+encodeURIComponent(state.map_image) : null,headers).catch(e=>notify(e.message));
  if (!board) return;
  const terrain = root.querySelector("[data-height-tool]");
  for (const trader of state.map_merchants || []) {
    const marker = document.createElement("button");
    marker.type="button";
    marker.className="map-merchant";
    marker.dataset.merchantCell=trader.cell.join(",");
    marker.title="Открыть торговлю · "+trader.name;
    marker.textContent="⚖";
    marker.setAttribute("aria-label",marker.title);
    const label=document.createElement("span");
    label.textContent=trader.name;
    marker.append(label);
    marker.style.left=100*trader.cell[0]*grid.grid_size_ft/grid.width+"%";
    marker.style.top=100*trader.cell[1]*grid.grid_size_ft/grid.height+"%";
    marker.addEventListener("click",event=>{
      event.stopPropagation();
      if (typeof window.openTraderModal==="function") window.openTraderModal(trader.id);
      else notify("Торговля недоступна в этом окне");
    });
    board.append(marker);
  }
  if (!terrain) return;
  const find = root.querySelector("[data-find-merchant]");
  const group = terrain.querySelector('optgroup[label="Торговцы"]');
  const help = root.querySelector("[data-light-help]");
  let timer, sequence = 0;
  find.oninput = () => {
    clearTimeout(timer);
    const id = ++sequence;
    const q = find.value.trim();
    group.querySelectorAll("[data-result]").forEach(o=>o.remove());
    terrain.value="";
    if (!q) return;
    timer = setTimeout(async ()=>{
      const data = await search("/gm/traders/search?q="+encodeURIComponent(q));
      if (id!==sequence || !find.isConnected) return;
      for (const row of data?.traders || []) {
        const option = new Option(row.name+" · "+row.type,"merchant-"+row.id);
        option.dataset.result="1";
        group.append(option);
      }
      if (!find.parentElement.hidden) help.textContent = !data ? "Поиск недоступен" :
        data.traders.length ? "Выберите торговца из списка и нажмите на клетку." : "Ничего не найдено";
    },240);
  };
  const form = root.querySelector("[data-backdrop-form]");
  if (!form) return;
  const input = form.querySelector("input[type=file]");
  const columns = form.querySelector("input[type=number]");
  const status = form.querySelector("output");
  const apply = form.querySelector("[data-apply-image]");
  const remove = form.querySelector("[data-remove-image]");
  const preview = form.querySelector("img");
  let raster;
  let previewUrl;
  function refresh() {
    if (!raster) return;
    const n = columns.valueAsNumber;
    const rows = Math.round(n*raster.ratio);
    const valid = !columns.value || (columns.checkValidity() && rows>=4 && rows<=100);
    apply.disabled = !valid;
    status.textContent = !valid ? "Нужно от 4 до 100 клеток по каждой стороне." :
      columns.value ? `${n} × ${rows} клеток · ${grid.grid_size_ft} фт. каждая` :
      `Фон займёт всё поле ${grid.width} × ${grid.height} фт. Пропорции могут измениться.`;
    preview.style.aspectRatio = columns.value && valid ? n+"/"+rows : grid.width+"/"+grid.height;
  }
  columns.oninput=refresh;
  input.onchange=async()=>{
    apply.disabled=true;
    raster=null;
    preview.hidden=true;
    status.textContent="Подготовка карты…";
    try {
      const file=input.files[0];
      const result=await prepareRaster(file);
      if (input.files[0]!==file || !form.isConnected) return;
      raster=result;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl=URL.createObjectURL(result.blob);
      preview.onload=()=>URL.revokeObjectURL(previewUrl);
      preview.src=previewUrl;
      preview.hidden=false;
      refresh();
    } catch (error) {status.textContent=error.message;}
  };
  async function send(clear) {
    const params=new URLSearchParams({expected_revision:state.revision,remove:clear});
    if (!clear && columns.value) params.set("columns",columns.value);
    form.disabled=true;
    status.textContent="Сохранение…";
    try {
      const response=await fetch(url+"?"+params,{method:"PUT",headers,body:clear?null:raster.blob});
      const result=await response.json();
      if (!response.ok) throw new Error(typeof result.detail==="string"?result.detail:"Обновите сцену и повторите попытку");
      save(result);
    } catch(error) {status.textContent=error.message;}
    finally {form.disabled=false;}
  }
  apply.onclick=()=>send(false);
  if (remove) remove.onclick=()=>send(true);
}
