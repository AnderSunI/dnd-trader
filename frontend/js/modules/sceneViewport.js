// Local table artwork stays out of the JSON snapshot and shared combat.
const views = new Map();
let texture;
function releaseTexture() {
  if (texture?.url) URL.revokeObjectURL(texture.url);
  texture = null;
}

function backgroundFile(key, file) {
  return new Promise((resolve,reject)=>{
    const open = indexedDB.open("dnd-trader-scene-backgrounds",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("images");
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      try {
        const tx=db.transaction("images",file===undefined?"readonly":"readwrite");
        const images=tx.objectStore("images");
        const request=file===undefined?images.get(key):file===null?images.delete(key):images.put(file,key);
        tx.oncomplete=()=>resolve(request.result);
        tx.onabort=()=>reject(tx.error);
      } catch(error) { reject(error); }
      finally { db.close(); }
    };
  });
}
export function forgetScene(key) {
  views.delete(key);
  if(texture?.key===key) releaseTexture();
  return backgroundFile(key,null);
}

export function viewportControls() {
  return `<div class="scene-controls">
    <button type="button" class="btn" data-view="out" aria-label="Уменьшить">−</button>
    <button type="button" class="btn" data-view="fit" title="Показать всю карту">100%</button>
    <button type="button" class="btn" data-view="in" aria-label="Увеличить">+</button>
    <button type="button" class="btn" data-view="pan" aria-pressed="false" title="Перетаскивать карту, не меняя объекты">Сдвиг</button>
    <button type="button" class="btn" data-view="image" title="Выбрать фон с устройства">Фон</button>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
    <button type="button" class="btn" data-view="remove" hidden>Убрать фон</button>
  </div><div class="scene-message" role="status"></div>`;
}

// Связываем масштабирование, прокрутку и видимую область карты с выбранной сценой.
export async function bindSceneView(root,key) {
  const maps=root.querySelectorAll(".master-runtime-scene-map");
  if(texture?.key!==key) releaseTexture();
  if(!maps.length || !key)return;
  const canvas=root.querySelector(".scene-canvas");
  if(canvas && canvas.dataset.sceneKey!==key){canvas.dataset.sceneKey=key;bindViewport(canvas,key);}
  const control=name=>canvas?.querySelector('[data-view="'+name+'"]');
  const message=canvas?.querySelector(".scene-message");
  function paint(file){
    if(!maps[0].isConnected)return;
    if(file!==undefined){
      releaseTexture();
      texture={key,url:file?URL.createObjectURL(file):null};
    }
    for(const map of maps){
      if(!map.dataset.originalBg)map.dataset.originalBg=map.style.backgroundImage||"none";
      if(!texture?.url){map.style.removeProperty("background-position");map.style.removeProperty("background-repeat");}
      if(texture?.url){
        map.style.backgroundImage='linear-gradient(#03101633,#03101644),url("'+texture.url+'")';
        map.style.backgroundSize="100% 100%, contain";
        map.style.backgroundPosition="center";
        map.style.backgroundRepeat="no-repeat";
      } else if(map.dataset.originalBg!=="none"){
        map.style.backgroundImage=map.dataset.originalBg;
        map.style.removeProperty("background-size");
      } else {
        map.style.removeProperty("background-image");
        map.style.removeProperty("background-size");
      }
    }
    if(canvas)control("remove").hidden=!texture?.url;
  }
  if(canvas){
    const input=canvas.querySelector("input[type=file]");
    control("image").onclick=()=>input.click();
    async function save(file){
      control("image").disabled=control("remove").disabled=true;
      try {
        if(file){
          if(!["image/jpeg","image/png","image/webp"].includes(file.type))throw Error();
          const bitmap=await createImageBitmap(file);
          bitmap.close();
        }
        await backgroundFile(key,file);
        if(!maps[0].isConnected){
          if(texture?.key===key)releaseTexture();
          if(root.querySelector(".scene-canvas")?.dataset.sceneKey===key) await bindSceneView(root,key);
          return;
        }
        paint(file);
        message.textContent=file?"Фон сохранён в этом браузере и растянут по сетке.":"Фон убран.";
      }catch{message.textContent="Не удалось сохранить фон. Проверьте формат файла и свободное место.";}
      finally {control("image").disabled=control("remove").disabled=false;}
    }
    input.onchange=()=>{const file=input.files[0];input.value="";if(file)save(file);};
    control("remove").onclick=()=>save(null);
  }
  if(texture?.key===key)paint();
  else try{paint((await backgroundFile(key))||null);}
  catch{if(message)message.textContent="Хранилище фонов недоступно.";}
}

function bindViewport(canvas,key){
  const box=canvas.querySelector(".scene-window");
  const button=name=>canvas.querySelector('[data-view="'+name+'"]');
  const view=views.get(key)||{scale:1,x:0,y:0};
  views.set(key,view);
  function remember(){
    view.x=box.scrollLeft/box.clientWidth||0;
    view.y=box.scrollTop/box.clientHeight||0;
  }
  let drag=null;
  function pan(on){
    box.classList.toggle("panning",on);
    button("pan").setAttribute("aria-pressed",String(on));
    drag=null;
  }
  function zoom(scale,x=.5,y=.5){
    const next=Math.max(1,Math.min(5,scale));
    const k=next/view.scale;
    box.style.setProperty("--zoom-width",next*100+"%");
    box.scrollLeft=((view.x+x)*k-x)*box.clientWidth;
    box.scrollTop=((view.y+y)*k-y)*box.clientHeight;
    view.scale=next;
    if(next===1)box.scrollTo(0,0);
    remember();
    button("fit").textContent=next*100+"%";
    button("out").disabled=next===1;
    button("pan").disabled=next===1 && box.scrollHeight<=box.clientHeight;
    button("in").disabled=next===5;
    if(next===1)pan(false);
  }
  zoom(view.scale);
  box.onscroll=remember;
  button("in").onclick=()=>zoom(view.scale+.5);
  button("out").onclick=()=>zoom(view.scale-.5);
  button("fit").onclick=()=>zoom(1);
  button("pan").onclick=()=>pan(!box.classList.contains("panning"));
  box.addEventListener("wheel",e=>{
    if(!e.altKey)return;
    e.preventDefault();
    const r=box.getBoundingClientRect();
    zoom(view.scale-Math.sign(e.deltaY)*.5,(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height);
  },{passive:false});
  box.onpointerdown=e=>{
    if(!box.classList.contains("panning") || !e.isPrimary)return;
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    drag={x:e.clientX+box.scrollLeft,y:e.clientY+box.scrollTop};
  };
  box.onpointermove=e=>{
    if(!drag||!box.hasPointerCapture(e.pointerId))return;
    box.scrollLeft=drag.x-e.clientX;
    box.scrollTop=drag.y-e.clientY;
    remember();
  };
  box.onlostpointercapture=()=>{drag=null;};
  box.addEventListener("click",e=>{if(box.classList.contains("panning"))e.stopPropagation();},true);
}
