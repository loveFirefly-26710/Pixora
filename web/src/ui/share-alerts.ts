import {request} from "../core/api";
import {getState,impersonator,subscribe} from "../core/state";
import {h,svg} from "../core/dom";

let count=0,sequence=0;
function account(){
  const user=getState().user;
  return user&&!user.must_change_password&&!impersonator()?user.uid:null;
}
let current:string|null=null;

function paint(el:HTMLElement){
  const active=account()===current&&count>0;
  el.hidden=!active;
  el.title="有 "+count+" 条分享即将到期";
  el.setAttribute("aria-label",el.title);
  el.querySelector("small")!.textContent=count>99?"99+":String(count);
}
export function shareAlert(){
  const link=h("a.share-alert",{href:"#/shares?status=due"},
    svg("M18 9a6 6 0 0 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8M10 20a2 2 0 0 0 4 0"),h("small"));
  paint(link);
  return link;
}
export async function refreshAlerts(clock=false){
  const uid=account(),id=++sequence;
  if(current!==uid){current=uid;count=0;document.querySelectorAll<HTMLElement>(".share-alert").forEach(paint)}
  if(!uid||document.hidden)return;
  try{
    const data=await request<{count:number}>("/shares/reminders");
    if(id!==sequence||uid!==account())return;
    count=data.count;
    document.querySelectorAll<HTMLElement>(".share-alert").forEach(paint);
    if(clock)window.dispatchEvent(new Event("pixora-share-clock"));
  }catch{/* Do not interrupt browsing if the next refresh can retry. */}
}
export function startShareAlerts(){
  subscribe(()=>{if(current!==account())void refreshAlerts()});
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)void refreshAlerts(true)});
  window.setInterval(()=>void refreshAlerts(true),60000);
  void refreshAlerts();
}
