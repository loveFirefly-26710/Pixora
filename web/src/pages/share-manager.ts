import {request} from "../core/api";
import {h,copyText} from "../core/dom";
import {openModal,confirmDialog} from "../core/modal";
import {getState} from "../core/state";
import {toastOk,toastError} from "../core/toast";
import type {PageContext} from "../core/router";
import {field,select} from "../ui/widgets";
import {refreshAlerts} from "../ui/share-alerts";

export type Share={
  code:string; protected:boolean|null; secret:string|null; title:string; preview:string|null;
  project:string; expires_at:number; remind_minutes:number;
  views:number; max_views:number; count:number;
};
type SharePage={page:number;size:number;total:number;items:Share[];projects:string[];now:number};
type Refresh=()=>Promise<void>;
const forever=253402300799;
const periods=[["0","不提醒"],["15","提前 15 分钟"],["60","提前 1 小时"],["1440","提前 1 天"],["4320","提前 3 天"]];
const filters=[["","全部有效链接"],["due","到期提醒"]];
const dateText=(seconds:number)=>seconds===forever?"长期有效":new Date(seconds*1000).toLocaleString("zh-CN",{hour12:false});
const projectList="share-project-names";
function projectField(value=""){
  const input=h("input.f",{value,placeholder:"留空为未分组",list:projectList,autocomplete:"off"});
  input.oninput=()=>input.setCustomValidity(Array.from(input.value.trim()).length>40?"项目名最多 40 个字符":"");
  return input;
}
function reminderField(minutes:number){
  return select(periods.map(([value,label])=>({value,label})),String(minutes));
}
function adjustReminder(control:HTMLSelectElement,long:boolean){
  control.disabled=long;
  if(long)control.value="0";
}
export function shareFormOptions(duration:HTMLSelectElement){
  const project=projectField(),reminder=reminderField(0);
  const suggestions=h("datalist",{id:projectList});
  project.addEventListener("focus",async()=>{
    try{
      const names=await request<string[]>("/shares/projects");
      if(project.isConnected)suggestions.replaceChildren(...names.map(name=>new Option(name,name)));
    }catch{/* Project names are optional. A new project can still be entered. */}
  },{once:true});
  const hint=h("div.tip");
  const sync=()=>{
    adjustReminder(reminder,duration.value==="0");
    hint.textContent=reminder.disabled?"长期有效的链接无需提醒。":Number(reminder.value)>=Number(duration.value)*60?
      "已进入提醒时段，创建后会在站内立即显示。":"开启后，临近到期时在站点顶部提醒你。";
  };
  reminder.onchange=duration.onchange=sync;sync();
  return {node:h("div.share-more",null,h("div.share-options",null,field("到期提醒",reminder),field("项目（选填）",project)),suggestions,hint),
    valid:()=>project.reportValidity(),value:()=>({project:project.value.trim(),remind_minutes:Number(reminder.value)})};
}
function period(item:Share,now:number){
  const delta=item.expires_at-now;
  return item.expires_at===forever?"长期有效":delta<=0?"已过期":delta<3600?Math.ceil(delta/60)+" 分钟后到期":
    delta<=86400?Math.ceil(delta/3600)+" 小时后到期":Math.ceil(delta/86400)+" 天后到期";
}

function editSettings(item:Share,refresh:Refresh){
  const project=projectField(item.project),reminder=reminderField(item.remind_minutes);
  const duration=select([["keep","保持原期限"],["24","从现在起 1 天"],["168","从现在起 7 天"],["720","从现在起 30 天"],["custom","指定日期和时间"],["0","长期有效"]].map(([value,label])=>({value,label})));
  duration.disabled=getState().user?.group?.allow_share===false;
  const date=h("input.f",{type:"datetime-local",required:true});
  const dt=new Date(item.expires_at===forever?Date.now()+86400000:item.expires_at*1000);
  date.value=new Date(dt.getTime()-dt.getTimezoneOffset()*60000).toISOString().slice(0,16);
  const custom=field("到期时间（本地时间）",date,"请选择未来 30 天内的时间。");
  const hint=h("div.tip");
  function expires(){
    if(duration.value==="keep")return item.expires_at;
    if(duration.value==="custom")return Math.floor(new Date(date.value).getTime()/1000);
    return duration.value==="0"?forever:Math.floor(Date.now()/1000)+Number(duration.value)*3600;
  }
  function sync(){
    custom.hidden=duration.value!=="custom";
    const expiry=expires();
    adjustReminder(reminder,expiry===forever);
    hint.textContent=reminder.disabled?"长期有效的链接无需提醒。":Number(reminder.value)>0&&expiry-Number(reminder.value)*60<=Date.now()/1000?
      "已在提醒时段内，保存后会立即显示站内提醒。":"到期前在站点顶部提醒你。调整期限会保留链接、提取码和已用次数。";
  }
  duration.onchange=reminder.onchange=date.oninput=sync;sync();
  const save=h("button.btn.pri",{text:"保存更改"});
  const dialog=openModal({title:"项目与期限",body:[h("b.share-name",{text:item.title}),h("p.tip",{text:"当前期限 · "+dateText(item.expires_at)}),
    field("项目",project),h("div.share-options",null,field("有效期",duration),field("到期提醒",reminder)),custom,hint],footer:[save]});
  save.onclick=async()=>{
    if(!project.reportValidity()||(!custom.hidden&&!date.reportValidity()))return;
    const expiry=expires(),minutes=Number(reminder.value);
    if(expiry===item.expires_at&&minutes===item.remind_minutes&&project.value.trim()===item.project){dialog.close();return}
    if(expiry!==forever&&(!Number.isFinite(expiry)||expiry<=Date.now()/1000||expiry>Date.now()/1000+30*86400))
      return toastError("请选择未来 30 天内的到期时间");
    save.disabled=true;
    try{
      await request("/shares/"+item.code+"/settings",{json:{project:project.value.trim(),remind_minutes:minutes,expires_at:expiry,previous_expiry:item.expires_at}});
      dialog.close();toastOk("分享设置已更新");void refreshAlerts();await refresh();
    }catch(e){toastError(e)}finally{save.disabled=false}
  };
}

export async function shareManager({outlet,query}:PageContext,editPin:(s:Share,r:Refresh)=>void,showLink:(title:string,secret:string,pin:string)=>void){
  const rows=h("div.px-table-wrap"),pager=h("nav.share-pager",{"aria-label":"分享分页"});
  const search=h("input.f",{type:"search",placeholder:"搜索分享标题或项目","aria-label":"搜索分享标题",maxLength:120});
  const filter=select(filters.map(([value,label])=>({value,label})),query.get("status")==="due"?"due":"");
  filter.setAttribute("aria-label","筛选分享状态");
  const groups=h("select.f",{"aria-label":"按项目筛选"},h("option",{value:"",text:"全部项目"}));
  const suggestions=h("datalist",{id:projectList});
  const count=h("span.share-summary",{"aria-live":"polite"});
  const tools=h("div.share-search",null,search,groups,filter,count);
  const help=h("p.share-help",null,"在",h("a",{href:"#/workspace",text:"我的图片"})," 或 ",h("a",{href:"#/albums/manage",text:"整理相册"}),"中创建分享。这里只显示有效链接。");
  help.hidden=getState().user?.group?.allow_share===false;
  const picked=new Map<string,Share>();
  const size=select([10,20,50].map(n=>({label:n+" 条/页",value:String(n)})),"20");
  size.setAttribute("aria-label","每页条数");
  const pagePick=h("input",{type:"checkbox","aria-label":"全选本页可停止的分享"});
  const selection=h("b",{"aria-live":"polite"});
  const batchStop=h("button.btn.sm.dgr",{text:"批量停止"});
  const move=h("button.btn.sm",{text:"移动到项目"});
  const clear=h("button.btn.sm",{text:"清空选择"});
  const bar=h("div.share-bulk",null,h("label",null,pagePick,"本页全选"),selection,move,batchStop,clear);
  const shell=h("section.px-shares",null,h("h1",{text:"分享链接"}),help,tools,suggestions,bar,rows,pager);
  outlet.append(shell);
  let page=1,seq=0,timer=0,offset=0,loading=false,mutation=false;
  let visible:Share[]=[];
  const now=()=>Math.floor(Date.now()/1000)+offset;
  const showEmpty=(text:string,action:string,click:()=>void)=>{
    rows.replaceChildren(h("div.share-empty",null,text,h("button.btn.sm",{text:action,on:{click}})));
  };
  const eligible=(s:Share)=>s.expires_at>now()&&(!s.max_views||s.views<s.max_views)&&!!s.preview;
  function sync(){
    const available=visible.filter(eligible);
    const num=available.filter(x=>picked.has(x.code)).length;
    pagePick.disabled=!available.length||loading||mutation;
    pagePick.checked=!!num&&num===available.length;
    pagePick.indeterminate=!!num&&num<available.length;
    for(const el of rows.querySelectorAll<HTMLInputElement>(".share-pick")){
      el.checked=picked.has(el.value);
      el.disabled=loading||mutation||!available.some(v=>v.code===el.value);
      el.closest("tr")?.classList.toggle("is-selected",el.checked);
    }
    selection.textContent=picked.size?"已选 "+picked.size+" 条":"";
    for(const button of [move,batchStop,clear]){
      button.hidden=!picked.size;button.disabled=loading||mutation;
    }
    bar.hidden=!available.length&&!picked.size;
  }
  function choose(items:Share[],checked:boolean){
    for(const item of items){
      if(!checked)picked.delete(item.code);
      else if(!picked.has(item.code)){
        if(picked.size===100){toastError("一次最多选择 100 条分享");break}
        picked.set(item.code,item);
      }
    }
    sync();
  }
  pagePick.onchange=()=>choose(visible.filter(eligible),pagePick.checked);
  clear.onclick=()=>{picked.clear();sync()};
  async function batch(action:"stop"|"group"){
    const selected=[...picked.values()];
    if(mutation||!selected.length)return;
    const stop=action==="stop",project=projectField();
    const list=h("ul.share-confirm",null,...selected.map(x=>h("li",null,h("b",{text:x.title}),h("small",{text:(x.project||"未分组")+" · "+dateText(x.expires_at)+" · "+x.code.slice(-6)}))));
    const accepted=await confirmDialog({title:(stop?"停止分享":"移动到项目")+" · "+selected.length+" 条",danger:stop,confirmText:stop?"确认停止":"确认移动",
      message:h("div",null,stop?h("p",{text:"将删除以下分享记录，链接和访问凭证立即失效。原图和相册保留。"}):field("目标项目",project,"留空可移出项目。"),list)});
    if(!accepted)return;
    if(!stop&&Array.from(project.value.trim()).length>40)return toastError("项目名最多 40 个字符");
    mutation=true;sync();
    try{
      const result=await request<{updated:string[];failed:{code:string;reason:string}[]}>("/shares/batch",{json:{action,codes:selected.map(x=>x.code),project:stop?undefined:project.value.trim()}});
      const summary=(stop?"已停止 ":"已移动 ")+result.updated.length+" 条分享";
      if(result.failed.length)openModal({title:summary+"，"+result.failed.length+" 条未处理",body:h("ul.share-confirm",null,...result.failed.map(x=>h("li",{text:picked.get(x.code)?.title+" · "+x.reason})))});
      else toastOk(summary);
      picked.clear();void refreshAlerts();await refresh();
    }catch(e){toastError(e)}finally{mutation=false;sync()}
  }
  batchStop.onclick=()=>void batch("stop");move.onclick=()=>void batch("group");

  function record(item:Share){
    const pinBox=h("div.share-pin-actions");
    const valid=eligible(item);
    const due=valid&&item.remind_minutes>0&&item.expires_at-now()<=item.remind_minutes*60;
    const actions=h("div.px-share-tools");
    const path="/shares/"+item.code;
    const mayShare=getState().user?.group?.allow_share!==false;
    const pick=h("input.share-pick",{type:"checkbox",value:item.code,"aria-label":"选择 "+item.title});
    pick.onchange=()=>choose([item],pick.checked);
    if(valid){
      if(item.secret){
        const url=location.origin+"/#/s/"+item.secret;
        const copy=h("button",{text:"复制链接"});
        copy.onclick=async()=>{if(await copyText(url))toastOk(item.protected?"链接已复制，请单独发送提取码":"分享链接已复制");else openModal({title:"复制链接",body:h("textarea.f",{readOnly:true,text:url})})};
        actions.append(h("a",{text:"预览",href:url,target:"_blank",rel:"noopener noreferrer",title:"以访客身份打开，点击查看将计入次数"}),copy);
        if(item.protected){
          const reveal=h("button.btn.sm.pin-open",{text:"查看提取码",type:"button"});
          reveal.onclick=async()=>{
            reveal.disabled=true;
            try{
              const result=await request<{pin:string|null}>(path+"/reveal",{method:"POST"});
              if(!shell.isConnected)return;
              if(result.pin)showLink("查看提取码",item.secret!,result.pin);
              else openModal({title:"暂时无法显示提取码",body:"此链接未保存可查看的提取码。请确认站点主密钥可用，或设置新的提取码。"});
            }catch(e){toastError(e);void refresh()}finally{reveal.disabled=false}
          };
          pinBox.append(reveal);
        }else pinBox.append(h("span.muted",{text:"无需提取码"}));
        if(mayShare)pinBox.append(h("button.pin-edit",{text:item.protected?"修改提取码":"设置提取码",on:{click:()=>editPin(item,refresh)}}));
      }else if(mayShare){
        pinBox.append(h("span.muted",{text:"旧版链接"}));
        const renew=h("button",{text:"重新生成链接"});
        renew.onclick=async()=>{
          if(!await confirmDialog({title:"重新生成链接",message:"旧链接将失效，保留期限、提醒和已用次数，并生成新的提取码。",confirmText:"确认换链"}))return;
          try{
            const r=await request<{secret:string;pin:string}>(path+"/renew",{method:"POST"});
            picked.delete(item.code);showLink("链接已重新生成",r.secret,r.pin);await refresh();
          }catch(e){toastError(e)}
        };
        actions.append(renew);
      }
      actions.append(h("button",{text:"项目与期限",on:{click:()=>editSettings(item,refresh)}}));
    }
    if(eligible(item)){
      const stop=h("button.px-danger",{text:"停止分享"});
      stop.onclick=async()=>{
        if(!await confirmDialog({title:"停止分享",message:"将删除「"+item.title+"」的分享记录，链接立即失效。原图和相册保留。",confirmText:"停止分享",danger:true}))return;
        stop.disabled=true;
        try{await request(path,{method:"DELETE"});picked.delete(item.code);stop.closest("tr")?.remove();toastOk("分享已停止，记录已删除");void refreshAlerts();await refresh()}catch(e){toastError(e)}finally{stop.disabled=false}
      };
      actions.append(stop);
    }
    if(!actions.childElementCount)actions.textContent="—";
    const caption=item.count+" 张 · 已打开 "+item.views+(item.max_views?" / "+item.max_views:"")+" 次";
    const img=h("img",{src:item.preview||"/favicon.svg?wing=2",loading:"lazy",alt:""});
    img.onerror=()=>{img.onerror=null;img.src="/favicon.svg?wing=2"};
    return h("tr",{"data-status":due?"due":"active"},
      h("td",null,h("div.px-share-mini",null,pick,img,h("div",null,h("b",{text:item.title}),h("small",{text:caption}),item.project?h("small.share-project",{text:item.project}):null))),
      h("td",{title:dateText(item.expires_at)},period(item,now()),valid&&item.remind_minutes?h("small.share-deadline",{text:due?"即将到期":periods.find(v=>+v[0]===item.remind_minutes)?.[1]+"提醒"}):null),
      h("td",null,pinBox),
      h("td",null,actions));
  }

  let expiryTimer=0;
  function render(data:SharePage){
    page=data.page;offset=data.now-Math.floor(Date.now()/1000);
    visible=data.items.filter(eligible);
    clearTimeout(expiryTimer);
    const nextExpiry=Math.min(...visible.map(v=>v.expires_at));
    if(nextExpiry<forever)expiryTimer=window.setTimeout(()=>{
      if(!shell.isConnected)return;
      for(const item of visible)if(!eligible(item))picked.delete(item.code);
      void refresh();void refreshAlerts();
    },Math.min(2147483647,Math.max(1,nextExpiry-now())*1000+100));
    for(const [code,item] of picked)if(!eligible(item))picked.delete(code);
    for(const item of visible)if(picked.has(item.code)){
      if(eligible(item))picked.set(item.code,item);else picked.delete(item.code);
    }
    const current=groups.value;
    const names=new Set(data.projects);
    if(current.startsWith("p:"))names.add(current.slice(2));
    groups.replaceChildren(new Option("全部项目",""),new Option("未分组","none"),...[...names].map(name=>new Option(name,"p:"+name)));
    groups.value=current;
    suggestions.replaceChildren(...data.projects.map(name=>new Option(name,name)));
    count.textContent="共 "+data.total+" 条";
    if(visible.length){
      rows.replaceChildren(h("table.px-records",null,h("thead",null,h("tr",null,...["分享内容","有效期","提取码","操作"].map(text=>h("th",{text})))),h("tbody",null,...visible.map(record))));
    }else if(search.value||groups.value||filter.value)showEmpty("没有符合条件的分享。","清除筛选",()=>{
      groups.value=filter.value=search.value="";reset();
    });
    else rows.replaceChildren(h("div.share-empty",null,help.hidden?"暂无有效链接。当前用户组未开放新建分享。":"当前没有正在分享的链接。",help.hidden?null:h("a.btn.sm",{href:"#/workspace",text:"去选图片"})));
    const pages=Math.max(1,Math.ceil(data.total/data.size));
    const go=(next:number)=>{page=next;void refresh().then(()=>tools.scrollIntoView({block:"nearest"}))};
    pager.replaceChildren(size,h("button.btn.sm",{text:"上一页",disabled:page===1,on:{click:()=>go(page-1)}}),
      h("span",{text:page+" / "+pages}),h("button.btn.sm",{text:"下一页",disabled:page>=pages,on:{click:()=>go(page+1)}}));
    pager.hidden=data.total<=10;
  }
  let controller:AbortController|undefined;
  async function refresh(){
    clearTimeout(timer);
    const ticket=++seq;
    controller?.abort();
    controller=new AbortController();
    loading=true;sync();rows.setAttribute("aria-busy","true");
    try{
      const data=await request<SharePage>("/shares",{query:{page,size:size.value,q:search.value.trim(),status:filter.value,
        ungrouped:groups.value==="none"||undefined,project:groups.value.startsWith("p:")?groups.value.slice(2):undefined},signal:controller.signal});
      if(ticket!==seq||!shell.isConnected)return;
      render(data);
    }catch(e){
      if(ticket!==seq||!shell.isConnected)return;
      visible=[];pager.hidden=true;count.textContent="";
      showEmpty("分享列表暂时无法加载。","重试",()=>void refresh());toastError(e);
    }finally{
      if(ticket===seq){loading=false;rows.removeAttribute("aria-busy");sync()}
    }
  }
  function reset(debounce=false){
    // Only persist the status in the hash. Search terms and project names stay local.
    const path="#/shares"+(filter.value?"?status="+filter.value:"");
    if(shell.isConnected && location.hash!==path)history.replaceState(history.state,"",path);
    page=1;picked.clear();clearTimeout(timer);seq++;
    loading=true;sync();
    if(debounce)timer=window.setTimeout(()=>void refresh(),220);
    else void refresh();
  }
  search.oninput=e=>{if(!(e as InputEvent).isComposing)reset(true)};
  search.addEventListener("compositionend",()=>reset(true));
  search.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)reset()};
  filter.onchange=groups.onchange=()=>reset();
  size.onchange=()=>{page=1;void refresh()};
  const tick=()=>{
    if(!shell.isConnected||loading||mutation||document.querySelector(".modal")||rows.contains(document.activeElement))return;
    if(filter.value==="due"||visible.some(x=>x.expires_at!==forever&&x.expires_at>now()-90))void refresh();
  };
  const cleanup=()=>{clearTimeout(expiryTimer);seq++;controller?.abort();clearTimeout(timer);window.removeEventListener("pixora-share-clock",tick)};
  window.addEventListener("pixora-share-clock",tick);
  window.addEventListener("hashchange",cleanup,{once:true});
  rows.textContent="正在加载分享…";
  await refresh();
}
