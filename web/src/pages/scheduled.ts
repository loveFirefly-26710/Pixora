import {request} from "../core/api";
import {h} from "../core/dom";
import {openModal} from "../core/modal";
import {getState} from "../core/state";
import {toastError,toastOk} from "../core/toast";

type Schedule = {id:number; name:string; recycle_at:number};

export function scheduleDialog(ids:number[], changed?:()=>void) {
  if(!ids.length || ids.length>100) return toastError(new Error("每次可设置 1–100 张图片"));
  const hours = h("input.f",{type:"number",min:"0",max:"8760",step:"1",value:"24","aria-label":"回收前保留小时数"});
  const preview = h("p.tip",{"aria-live":"polite"});
  const save = h("button.btn.pri",{text:"设置定时回收"});
  const days = getState().site?.recycle_retention_days;
  function update(){
    const value=hours.valueAsNumber;
    save.disabled=!Number.isInteger(value)||value<0||value>8760;
    save.textContent=value===0?"取消定时回收":"设置定时回收";
    preview.textContent=save.disabled?"请输入 0 至 8760 的整数":value===0?"图片会保留在原相册":
      "预计回收时间 "+new Date(Date.now()+value*3600000).toLocaleString();
  }
  hours.oninput=update;
  update();
  const dialog=openModal({
    title:"定时回收 · "+ids.length+" 张图片",
    body:[
      h("label.fld",null,"从现在起保留的小时数",hours),
      h("div.flexline",null,...[1,24,168,720,0].map((v,i)=>h("button.btn.sm",{
        type:"button",text:["1 小时","1 天","7 天","30 天","取消定时"][i],
        on:{click:()=>{hours.value=String(v);update()}}
      }))),
      preview,
      h("p",{style:{color:days===0?"var(--danger)":"var(--muted)"},text:days===0?
        "回收站已关闭，到期后将永久删除，无法恢复。":
        "到期后按站点当时的回收策略执行。当前保留 "+(days??"—")+" 天，关闭回收站后会直接删除。"}),
      h("p.tip",{text:"保存会覆盖已有计划。后台每分钟扫描，已下载或已缓存的副本不受影响。"})
    ],footer:[save],
  });
  save.onclick=async()=>{
    save.disabled=true;
    const value=hours.valueAsNumber;
    try{
      await request("/images/recycling",{method:"PATCH",json:{ids,hours:value}});
      dialog.close();toastOk(value?"已设置定时回收":"已取消定时回收");changed?.();
    }catch(err){toastError(err)}finally{update()}
  };
}

export function scheduledImages(){
  const rows=h("div");
  const query=h("input.f",{type:"search",placeholder:"搜索文件名","aria-label":"搜索定时图片"});
  const more=h("button.btn.sm",{text:"显示更多",hidden:true});
  openModal({title:"定时回收",body:[query,rows,more]});
  let entries:Schedule[]=[],limit=30;
  function render(){
    const list=entries.filter(row=>row.name.toLowerCase().includes(query.value.trim().toLowerCase()));
    rows.replaceChildren(...list.slice(0,limit).map(row=>h("div.px-row",null,
      h("div",{style:{overflowWrap:"anywhere"}},h("b",{text:row.name}),
        h("div.tip",{text:"#"+row.id+" · "+new Date(row.recycle_at*1000).toLocaleString()})),
      h("button.btn.sm",{text:"改期或取消",on:{click:()=>scheduleDialog([row.id],refresh)}}))));
    if(!list.length)rows.append(h("p.tip",{text:entries.length?"未找到匹配的图片":"暂无计划，可在上传完成后或从相册中选择图片设置。"}));
    more.hidden=list.length<=limit;
  }
  async function refresh(){
    try{entries=await request<Schedule[]>("/images/recycling");render()}catch(err){toastError(err)}
  }
  query.oninput=()=>{limit=30;render()};
  more.onclick=()=>{limit+=30;render()};
  void refresh();
}
