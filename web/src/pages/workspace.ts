import {scheduleMasonry} from "../ui/masonry";

import {editImageInfo} from "../ui/image-info";
import {albumTree} from "../core/album-tree";
import {canUpload as uploadAllowed} from "../ui/navigation";
import {editPicture} from "./tools";
import {openLightbox} from "../ui/lightbox";
import {thumbImage} from "../ui/widgets";
import {scheduledImages} from "./scheduled";
import {navIcon} from "../ui/nav-icon";
import {h,svg} from "../core/dom";
import {request,requestPage} from "../core/api";
import {getState,loadMe} from "../core/state";
import {formatBytes} from "../core/format";
import {linkDialog,saveFile} from "../core/links";
import {toastError,toastOk} from "../core/toast";
import type {PageContext} from "../core/router";
import type {AlbumList,ImageItem} from "../core/types";
import {confirmDialog,promptDialog,openModal} from "../core/modal";
import {shareImages} from "./sharing";



export function favoriteButton(item:ImageItem) {
  const btn = h("button.btn.sm", {type:"button"});
  const sync = () => {
    btn.textContent = item.favorite ? "★ 已收藏" : "☆ 收藏";
    btn.setAttribute("aria-pressed", String(!!item.favorite));
  };
  sync();
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await setFavorites([item], !item.favorite);
      sync();
    } catch (err) { toastError(err); } finally { btn.disabled = false; }
  };
  return btn;
}

export async function setFavorites(items:ImageItem[],selected:boolean){
  await request("/favorites",{json:{ids:items.map(x=>x.id),selected}});
  for (const item of items) item.favorite = selected;
  toastOk((selected?"已收藏 ":"已取消收藏 ")+items.length+" 张图片");
}
export async function workspace(ctx:PageContext){
  const {outlet,path}=ctx, user=getState().user;
  if(!user)return;
  const onlyFav=path==="/favorites";
  const site=getState().site;
  const canUpload=uploadAllowed();
  const canShare=user.group?.allow_share!==false;
  const summary=h("p.tip");
  const describe=(u:typeof user)=>{summary.textContent=onlyFav?"已收藏的图片仍保留在原相册。":u.stats.image_count+" 张图片 · "+u.stats.album_count+" 本相册 · 已用 "+formatBytes(u.used_bytes)+" / "+(u.quota_bytes>0?formatBytes(u.quota_bytes):"不限容量")};
  describe(user);
  const hero=h("div.px-gallery-heading",null,h("h1",{text:onlyFav?"收藏":"我的图片"}),summary);
  const grid=h("div.px-grid.px-wall"),next=h("button.btn.gallery-next",{text:"加载更多"}),status=h("span.tip",{role:"status"});
  const empty=h("div.library-empty",{hidden:true});
  const meter=h("progress.library-usage",{"aria-label":"个人空间已用容量",max:Math.max(1,user.quota_bytes),value:user.used_bytes});
  if (!onlyFav && user.quota_bytes>0) hero.append(meter);
  let list = false;
  try { list = localStorage.getItem("pixora-library-view")==="list"; } catch { /* 使用默认视图 */ }
  const viewButtons = ["图片墙","列表"].map((label,index)=>{
    const button=h("button",{type:"button","aria-label":label,title:label},index?svg("M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12"):navIcon("⊞"));
    button.onclick=()=>{
      list=index===1;
      try { localStorage.setItem("pixora-library-view",list?"list":"wall"); } catch { /* 隐私模式 */ }
      updateView();
    };
    return button;
  });
  function updateView(){
    grid.classList.toggle("library-list",list);
    viewButtons.forEach((b,i)=>b.setAttribute("aria-pressed",String(list===(i===1))));
    if (!list) scheduleMasonry(grid);
  }
  updateView();
  type Filters = Record<string,string>;
  type Saved = {name:string; filters:Filters};
  const choose=(label:string, options:Record<string,string>) => h("select.f",{"aria-label":label},
    ...Object.entries(options).sort(([a],[b])=>Number(!b)-Number(!a)).map(([value,text])=>h("option",{value,text})));
  const controls:Record<string,HTMLSelectElement|HTMLInputElement>={
    q:h("input.f",{type:"search",placeholder:"搜索文件名、标题",maxLength:120,"aria-label":"搜索图片"}),
    tag:h("input.f",{placeholder:"标签",maxLength:120,"aria-label":"标签"}),
    visibility:choose("可见性",{"":"全部权限",private:"私有",public:"公开"}),
    orientation:choose("画面方向",{"":"全部方向",landscape:"横图",portrait:"竖图",square:"方图"}),
    mime:choose("图片格式",{"":"全部格式",...Object.fromEntries(["png","jpeg","webp","gif","avif","heic","bmp","tiff","svg+xml"].map(v=>["image/"+v,v.split("+")[0].toUpperCase()]))}),
    min_bytes:choose("最小体积",{"":"最小体积不限","1048576":"至少 1 MiB","5242880":"至少 5 MiB","10485760":"至少 10 MiB"}),
    max_bytes:choose("最大体积",{"":"最大体积不限","524288":"至多 512 KiB","1048576":"至多 1 MiB","5242880":"至多 5 MiB","10485760":"至多 10 MiB"}),
    sort:choose("排列方式",{newest:"最新上传",oldest:"最早上传",largest:"大图优先",smallest:"小图优先",name:"名称顺序"}),
  };
  controls.q!.value=ctx.query.get("q")??"";
  const values=():Filters=>{
    const filters:Filters={};
    for(const [key,el] of Object.entries(controls))if(el.value.trim())filters[key]=el.value.trim();
    if(onlyFav)filters.favorites="1";
    return filters;
  };
  const results:ImageItem[]=[];
  let page=1,total=0;
  let anchor:number|null=null;
  const picked=new Set<number>();
  const bulk=h("div.flexline.px-bulk",{role:"group","aria-label":"批量管理图片"});
  const selected=()=>results.filter(f=>picked.has(f.id));
  async function batch(action:"move"|"delete"){
    const ids=Array.from(picked);
    if(!ids.length)return;
    async function send(album_id?:number){
      const {affected}=await request<{affected:number}>("/images/batch",{json:{action,ids,album_id}});
      toastOk((action==="move"?"已移到目标相册":site?.recycle_retention_days?"已移入回收站":"已永久删除")+" · "+affected+" 张图片");
      if(action==="delete")void loadMe().then(u=>{if(u){describe(u);meter.setAttribute("value",String(u.used_bytes))}}).catch(toastError);
      await reset();
    }
    try{
      if(action==="delete"){
        const keep=site?.recycle_retention_days??0;
        if(await confirmDialog({title:keep?"移入回收站":"永久删除",danger:true,confirmText:keep?"移入回收站":"永久删除",
          message:keep?"所选 "+ids.length+" 张图片可在 "+keep+" 天内恢复。":"回收站已关闭，将永久删除 "+ids.length+" 张图片，无法恢复。"}))await send();
      }else{
        const {albums}=await request<AlbumList>("/albums");
        const dest=h("select.f",{"aria-label":"目标相册"},...albumTree(albums).map(({album,path})=>h("option",{value:String(album.id),text:path})));
        const ok=h("button.btn.pri",{text:"确认移动",disabled:!albums.length});
        const modal=openModal({title:"移动 "+ids.length+" 张图片",body:[dest],footer:[ok]});
        ok.onclick=async()=>{ok.disabled=true;try{await send(Number(dest.value));modal.close()}catch(e){toastError(e)}finally{ok.disabled=false}};
      }
    }catch(e){toastError(e)}
  }
  const updateBulk=(visible:ImageItem[])=>{
    const all=picked.size===visible.length;
    status.textContent=total===visible.length?"共 "+total+" 张":"已加载 "+visible.length+" / "+total+" 张";
    empty.hidden=!!visible.length;
    if (!visible.length) {
      const filtered=Object.keys(active).some(k=>k!=="sort"&&k!=="favorites");
      const title=filtered?"没找到符合条件的图片":onlyFav?"还没有收藏":"还没有图片";
      const hint=filtered?"换个关键词，或清除筛选查看全部图片。":onlyFav?"在「我的图片」中勾选图片，再点「收藏」。":canUpload?"从设备选择图片，也可以在上传页直接粘贴。":"此账号暂时没有可显示的图片。";
      empty.replaceChildren(navIcon(onlyFav?"♡":"▧"),h("h2",{text:title}),h("p.tip",{text:hint}));
      if(filtered)empty.append(h("button.btn.pri",{text:"清除筛选",on:{click:()=>apply({})}}));
      else if(onlyFav||canUpload)empty.append(h("a.btn.pri",{text:onlyFav?"浏览我的图片":"上传图片",href:onlyFav?"#/workspace":"#/upload"}));
    }
    exportBtn.disabled=!visible.length;
    if (picked.size && bulk.parentNode===bar) bar.after(bulk);
    if (!picked.size && bulk.parentNode!==bar) bar.prepend(bulk);
    bulk.replaceChildren();
    if(visible.length)bulk.append(h("button.btn.sm",{text:all?"取消全选":"全选已加载",title:"只选择已加载的图片，按住 Shift 可连续选择",on:{click:()=>{
      anchor=null;picked.clear();if(!all)visible.forEach(x=>picked.add(x.id));syncSelection();
    }}}));
    if(picked.size){
      const items=selected(),on=!items.every(x=>x.favorite);
      const star=h("button.btn.sm",{text:on?"收藏":"取消收藏"});
      star.onclick=async()=>{
        star.disabled=true;
        try{
          await setFavorites(items,on);
          if (ctx.signal.aborted) return;
          if(onlyFav)await reset();else syncSelection();
        }catch(e){toastError(e)}finally{star.disabled=false}
      };
      bulk.append(h("b",{role:"status",text:"已选 "+picked.size+" 张"}),star,
        h("button.btn.sm.action-links",{text:"获取链接",title:"选择直链、Markdown 或其他格式",on:{click:()=>linkDialog(selected())}}),
        h("button.btn.sm",{text:"移到相册",on:{click:()=>batch("move")}}));
      if(canShare)bulk.append(h("button.btn.sm",{text:picked.size>100?"分享上限 100 张":"分享",disabled:picked.size>100,title:"创建可设期限和提取码的分享链接",on:{click:()=>shareImages([...picked])}}));
      if(!all)bulk.append(h("button.btn.sm.gho",{text:"取消选择",on:{click:()=>{anchor=null;picked.clear();syncSelection()}}}));
      bulk.append(h("button.btn.sm.dgr",{text:site?.recycle_retention_days?"移入回收站":"永久删除",on:{click:()=>batch("delete")}}));
    }else if(visible.length){
      bulk.append(h("span.selection-hint",{text:"按住 Shift 可连续选择"}));
    }
  };
  function syncSelection() {
    grid.querySelectorAll<HTMLInputElement>(".px-pick").forEach((box,i)=>{
      const item=results[i];
      box.checked=picked.has(item.id);
      const tile=box.closest("article")!;
      tile.classList.toggle("picked",box.checked);
      tile.classList.toggle("starred",!!item.favorite);
    });
    updateBulk(results);
  }
  // 后续页只追加新卡片，已解码的图片、键盘焦点和滚动位置保留。
  const render=()=>{
    const visible=results;
    updateBulk(visible);
    grid.append(...visible.slice(grid.childElementCount).map(x=>{
      const name=x.title||x.original_name||x.short_hash;
      const img=thumbImage({...x,title:name});
      if(x.width&&x.height)img.style.aspectRatio=x.width+" / "+x.height;
      img.addEventListener("load",()=>scheduleMasonry(grid),{once:true});
      const preview=()=>openLightbox(visible,x,{onLinks:item=>linkDialog([item]),onInfo:item=>editImageInfo(item,()=>void reset()),onEdit:editPicture,onShare:canShare?item=>shareImages([item.id]):undefined});
      img.tabIndex=0;img.setAttribute("role","button");img.setAttribute("aria-label","预览 "+name);
      const choose=(shift:boolean,on:boolean)=>{
        const start=visible.findIndex(i=>i.id===anchor),end=visible.indexOf(x);
        if(shift&&start>=0)visible.slice(Math.min(start,end),Math.max(start,end)+1).forEach(i=>picked.add(i.id));
        else {anchor=x.id;if(on)picked.add(x.id);else picked.delete(x.id)}
        syncSelection();
      };
      img.onclick=e=>e.shiftKey?choose(true,true):preview();
      img.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();preview()}};
      const pick=h("input.px-pick",{type:"checkbox",checked:picked.has(x.id),"aria-label":"选择 "+name});
      pick.onclick=e=>choose(e.shiftKey,pick.checked);
      return h("article.px-tile",{class:x.favorite?"starred":""},pick,img,
        h("span.library-star",{"aria-label":"已收藏",title:"已收藏"},navIcon("♡")),
        h("b",{text:name,title:name}),
        h("small",null,h("span",{text:x.visibility==="public"?"公开":"私有",class:x.visibility==="public"?"published":""}),
          h("span",{text:formatBytes(x.size)}),h("time",{text:x.upload_time.slice(0,10)})));
    }));
    if (!list) scheduleMasonry(grid);
    exportBtn.onclick=()=>saveFile("pixora-images.json",new Blob([JSON.stringify(visible,null,2)],{type:"application/json"}));
  };
  const exportBtn=h("button.btn.sm",{text:"导出清单",title:"将已加载图片的信息导出为 JSON，不包含图片文件",disabled:true});
  const save=h("button.btn.sm",{type:"button",text:"保存为智能相册",title:"保存当前筛选条件，符合条件的新图片也会自动显示"});
  const resetBtn=h("button.btn.sm.library-reset",{type:"button",text:"重置",title:"清除搜索和筛选条件，恢复默认排序"});
  const shelf=h("div.px-shelf",{"aria-label":"智能相册"});
  const fields:Filters={tag:"标签",visibility:"可见性",orientation:"画面方向",mime:"图片格式",min_bytes:"最小体积",max_bytes:"最大体积"};
  const filterError=h("div.library-validation",{role:"alert",hidden:true,id:"filter-error"});
  controls.max_bytes!.setAttribute("aria-describedby","filter-error");
  const filterLabel=h("span",{text:"筛选"});
  const advanced=h("details.ff-advanced",null,
    h("summary",null,navIcon("⚙"),filterLabel),
    h("div.px-filter",null,...Object.entries(fields).map(([key,text])=>h("label",null,text,controls[key]))));
  const form=h("form.ff-search.library-search",{role:"search"},
    h("div.library-query",null,svg("M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6"),controls.q!,
      h("button.btn.pri",{type:"submit",text:"搜索"})),
    controls.sort!,resetBtn,advanced);
  const views=h("div.library-views",{role:"group","aria-label":"浏览方式"},...viewButtons);
  const scheduled=h("button.btn.sm",{text:"定时回收",title:"查看或取消已安排的回收任务",on:{click:scheduledImages}});
  const tools=h("div.flexline.library-tools",null,save,exportBtn,scheduled);
  const chips=h("div.library-chips");
  function showFilters(filters:Filters){
    chips.replaceChildren();
    for(const [key,value] of Object.entries(filters)) {
      if (key==="favorites"||key==="sort")continue;
      const control=controls[key];
      if(!control)continue;
      const label=control instanceof HTMLSelectElement?control.selectedOptions[0].text:(key==="tag"?"标签 ":"搜索 ")+value;
      const chip=h("button",{type:"button",text:label+"  ×",title:"移除 "+label,"aria-label":"移除 "+label});
      chip.onclick=()=>{const copy={...filters};delete copy[key];apply(copy)};
      chips.append(chip);
    }
  }
  const toolsToggle=h("button.btn.sm.library-more",{type:"button",text:"图库工具","aria-expanded":"false"});
  toolsToggle.onclick=()=>toolsToggle.setAttribute("aria-expanded",String(tools.classList.toggle("expanded")));
  const bar=h("div.library-bar",null,bulk,status,views);
  outlet.append(h("div.px-row.gallery-head",null,hero,toolsToggle,tools),shelf,form,filterError,chips,bar,empty,grid,next);

  let active:Filters=values();
  let controller:AbortController|undefined;
  async function load(){
    if(ctx.signal.aborted)return;
    controller?.abort();
    const current=controller=new AbortController();
    next.disabled=true;next.textContent="正在加载…";
    grid.setAttribute("aria-busy","true");
    status.textContent="正在查询图库…";
    try{
      const response=await requestPage<ImageItem>("/images",{
        query:{...active,page,per_page:24},signal:current.signal,
      });
      if(current.signal.aborted)return;
      total=response.meta.total;
      const loaded=new Set(results.map(x=>x.id));
      results.push(...response.items.filter(x=>!loaded.has(x.id)));
      next.hidden=page>=response.meta.total_pages;
      page++;next.textContent="加载更多";render();
    }catch(err){
      if(current.signal.aborted)return;
      status.textContent=results.length?"下一页加载失败，已保留当前选择。":"图库加载失败，请检查网络后重试。";
      next.hidden=false;next.textContent="重试";toastError(err);
    }finally{if(!current.signal.aborted){next.disabled=false;grid.setAttribute("aria-busy","false")}}
  }
  async function reset(){
    const filters=values();
    if (!valid(filters)) return;
    active=filters;
    showFilters(active);
    empty.hidden=true;
    const count=Object.keys(active).filter(key=>!["q","sort","favorites"].includes(key)).length;
    filterLabel.textContent=count?"筛选 "+count:"筛选";
    anchor=null;picked.clear();bulk.replaceChildren();bar.prepend(bulk);results.length=0;
    grid.replaceChildren();
    exportBtn.disabled=true;
    next.hidden=true;
    page=1;
    await load();
  }
  function apply(filters:Filters){
    for(const [key,el] of Object.entries(controls))el.value=filters[key]??(key==="sort"?"newest":"");
    void reset();
  }
  async function readShelf(){
    const saved=await request<Saved[]>("/smart-albums",{signal:ctx.signal});
    const albums=saved.filter(x=>(x.filters.favorites==="1")===onlyFav);
    shelf.replaceChildren(...albums.map(({name,filters})=>{
      const remove=h("button",{type:"button",text:"×","aria-label":"删除智能相册 "+name});
      remove.onclick=async()=>{
        if(!await confirmDialog({title:"删除智能相册",message:"移除「"+name+"」的筛选条件，保留所有图片。",confirmText:"删除"}))return;
        try{
          await request("/smart-albums",{method:"DELETE",query:{name}});
          await readShelf();
        }catch(err){toastError(err)}
      };
      return h("span",null,h("button",{type:"button",text:"✧ "+name,on:{click:()=>apply(filters)}}),remove);
    }));
  }
  function valid(filters: Filters){
    if(filters.min_bytes&&filters.max_bytes&&Number(filters.min_bytes)>Number(filters.max_bytes)){
      advanced.setAttribute("open","");
      controls.max_bytes!.focus();
      controls.max_bytes!.setAttribute("aria-invalid","true");
      filterError.hidden=false;
      filterError.textContent="最大体积不能小于最小体积，请调整后再筛选。";
      return false;
    }
    filterError.hidden=true;
    filterError.textContent="";
    controls.max_bytes!.removeAttribute("aria-invalid");
    return true;
  }
  save.onclick=async()=>{
    const filters=values();
    if (!valid(filters)) return;
    const name=await promptDialog({title:"保存智能相册",label:"名称",hint:"保存当前筛选和排序。新上传且符合条件的图片会自动出现。"});
    if(!name?.trim())return;
    save.disabled=true;
    try{
      await request("/smart-albums",{json:{name:name.trim(),filters}});
      toastOk("已保存智能相册");
      await readShelf();
      apply(filters);
    }catch(err){toastError(err)}finally{save.disabled=false}
  };
  form.onsubmit=e=>{e.preventDefault();void reset()};
  form.onchange=e=>{if(e.target instanceof HTMLSelectElement||e.target===controls.tag)void reset()};
  controls.q!.addEventListener("search",()=>{if(!controls.q!.value&&active.q)void reset()});
  resetBtn.onclick=()=>apply({});
  next.onclick=load;
  ctx.signal.addEventListener("abort",()=>controller?.abort(),{once:true});
  await Promise.all([
    readShelf().catch(err=>{if(!ctx.signal.aborted)toastError(err)}),
    reset(),
  ]);
}
